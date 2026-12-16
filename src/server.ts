import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import * as z from 'zod';
import { AuthenticationError, CoziClient } from './cozi/index.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { registerCoziTools } from './tools/index.js';
import { toolResult } from './tools/untrusted.js';

export const configSchema = z.object({
  username: z.string().describe('Cozi account username/email'),
  password: z.string().describe('Cozi account password'),
  readOnly: z.boolean().optional().describe('Expose read-only MCP tools and hide write tools'),
  timeZone: z.string().optional().describe("IANA zone for the local-time stamp; defaults to this machine's"),
});
export type Config = z.infer<typeof configSchema>;

/**
 * Credentials reach this process through env vars that bin.ts reads once at
 * startup, so editing them in an MCP client's settings has no effect on a
 * server that is already running. Every auth failure repeats this, because the
 * symptom — a password the user just corrected that still fails — otherwise
 * gives no hint that a restart is the actual fix.
 */
const STALE_CREDENTIAL_HINT =
  'Cozi rejected the credentials this server started with. COZI_USERNAME and ' +
  'COZI_PASSWORD are read once when the process starts, so if you just changed ' +
  'them in your MCP client, fully restart that client (quit it, do not just ' +
  'reload) so this server is respawned with the new values.';

/**
 * Advertised in the MCP handshake, and asserted against package.json and
 * manifest.json by tests/version-consistency.test.ts — a release that bumps one
 * file but not the others fails CI instead of shipping a server that misreports
 * which build is actually running.
 */
export const SERVER_VERSION = '2.7.4';

const clients = new Map<string, { client: CoziClient; authAt: number }>();
const cacheKey = (username: string, password: string) => `${username}\u0000${password}`;

// VULN-007: throttle repeated fresh-auth attempts per username to prevent an
// unauthenticated actor from using this server as a credential oracle/relay.
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_BASE_MS = 1_000;
const LOCKOUT_CAP_MS = 15 * 60 * 1_000;
const authFailures = new Map<string, { fails: number; lockedUntil: number }>();
// One password login at a time per credentials: tool calls made in parallel on an
// empty or stale cache would otherwise each log in, and each failure would count
// towards the lockout below.
const logins = new Map<string, Promise<CoziClient>>();

export async function getClient(username: string, password: string): Promise<CoziClient> {
  if (!username || !password) {
    throw new AuthenticationError('Cozi username and password must be provided');
  }
  const key = cacheKey(username, password);

  // VULN-004: cache hits are re-validated once the token nears expiry so a
  // rotated/revoked password stops working instead of living forever. This fires
  // at 90% of the token's life, before the client's own cookie refresh (60 s
  // before expiry) would, and on purpose: a refresh cookie outlives a changed
  // password, so through this server a token is only ever renewed by a password
  // login. The cookie refresh still serves a 401 in the middle of a session.
  const entry = clients.get(key);
  if (entry) {
    const life = entry.client.tokenLifetimeMs;
    const stale = life != null && Date.now() - entry.authAt >= life * 0.9;
    if (!stale) return entry.client;
    clients.delete(key);
  }

  let login = logins.get(key);
  if (!login) {
    login = freshClient(username, password, key).finally(() => logins.delete(key));
    logins.set(key, login);
  }
  return login;
}

async function freshClient(username: string, password: string, key: string): Promise<CoziClient> {
  const failure = authFailures.get(username);
  if (failure && Date.now() < failure.lockedUntil) {
    const retryInSeconds = Math.ceil((failure.lockedUntil - Date.now()) / 1000);
    throw new AuthenticationError(
      `Too many failed login attempts; try again in ${retryInSeconds}s. ${STALE_CREDENTIAL_HINT}`,
    );
  }

  const client = new CoziClient(username, password);
  try {
    await client.authenticate();
  } catch (err) {
    const current = authFailures.get(username) ?? { fails: 0, lockedUntil: 0 };
    current.fails += 1;
    if (current.fails >= LOCKOUT_THRESHOLD) {
      const backoff = Math.min(
        LOCKOUT_BASE_MS * 2 ** (current.fails - LOCKOUT_THRESHOLD),
        LOCKOUT_CAP_MS,
      );
      current.lockedUntil = Date.now() + backoff;
    }
    authFailures.set(username, current);

    // Rejected credentials are by far the most common failure here, and the
    // bare 'Authentication failed' that http.ts produces sends people looking
    // in the wrong place. Only the message is rewritten — the status code and
    // response data carry through untouched, and nothing derived from the
    // credentials themselves is added to it (VULN-006).
    if (err instanceof AuthenticationError) {
      throw new AuthenticationError(
        `${err.message}. ${STALE_CREDENTIAL_HINT}`,
        err.statusCode,
        err.responseData,
      );
    }
    throw err;
  }
  authFailures.delete(username);
  clients.set(key, { client, authAt: Date.now() });
  return client;
}

export function _resetClientCache(): void {
  clients.clear();
  logins.clear();
  authFailures.clear();
}

/**
 * The SDK otherwise builds an Ajv validator for every server (~4 ms of CPU the first time,
 * ~0.3 ms after), only ever used to check replies to elicitation requests. This server
 * never elicits, and the Worker builds a server per request against a 10 ms CPU budget.
 * It refuses rather than waves through, should elicitation ever be added.
 */
const noElicitation: jsonSchemaValidator = {
  getValidator: () => () => ({ valid: false, data: undefined, errorMessage: 'cozi-mcp does not use elicitation' }),
};

/**
 * `getClient` defaults to the per-credentials cache above. The remote Worker passes its
 * own: module-level promises shared across Worker requests can hang once the request
 * that created them ends, so it builds one client per request instead.
 */
export default function createServer({
  config,
  getClient: clientFor = () => getClient(config.username, config.password),
}: {
  config: Config;
  getClient?: () => Promise<CoziClient>;
}): McpServer {
  const server = new McpServer(
    { name: 'cozi-mcp', version: SERVER_VERSION },
    // GHSA-46jr-4wx8-v453: bounds the work one tools/call can make validation do.
    { instructions: SERVER_INSTRUCTIONS, maxToolInputElements: 10_000, jsonSchemaValidator: noElicitation },
  );
  registerCoziTools(server, clientFor, config.readOnly === true ? 'read-only' : 'read-write', config.timeZone);
  // Registered here rather than in tools/, which would have to import this module back.
  server.registerTool(
    'server_version',
    {
      title: 'Version of this Cozi connector',
      description:
        'The version of cozi-mcp, the Cozi connector these tools come from. Returns: {name, version}. ' +
        'Call it when the user asks which version they have, or whether an update has arrived.',
      inputSchema: {},
    },
    async () => toolResult({ name: 'cozi-mcp', version: SERVER_VERSION }, config.timeZone),
  );
  return server;
}
