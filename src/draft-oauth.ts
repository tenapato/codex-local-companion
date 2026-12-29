import OAuth from '@node-oauth/oauth2-server';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Failure } from './errors.js';

export type Provider = 'claude' | 'gemini';
type Registration = { id: Provider; secret: string; callback: string };
const random = () => randomBytes(24).toString('base64url');
const matches = (a: string, b: string) =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function googleCallback(value: string) {
  return (
    /^https:\/\/oauth-redirect\.googleusercontent\.com\/[ra]\/[A-Za-z0-9._-]+$/.test(value) &&
    new URL(value).href === value
  );
}

export function registrations(env: NodeJS.ProcessEnv): Registration[] {
  const clients: Registration[] = [];
  const claude = env.CLC_CLAUDE_CLIENT_SECRET;
  const gemini = env.CLC_GEMINI_CLIENT_SECRET;
  if (claude)
    clients.push({ id: 'claude', secret: claude, callback: 'https://claude.ai/api/mcp/auth_callback' });
  if (gemini) {
    const callback = env.CLC_GEMINI_REDIRECT_URI ?? '';
    if (!googleCallback(callback)) throw new Failure('invalid_gemini_callback');
    clients.push({ id: 'gemini', secret: gemini, callback });
  }
  if (clients.some((c) => !/^[a-zA-Z0-9_-]{32,128}$/.test(c.secret)) || (claude && claude === gemini))
    throw new Failure('invalid_connector_secret');
  return clients;
}

function parameters(values: URLSearchParams) {
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of values) {
    if (key in fields) throw new Failure('invalid_request');
    fields[key] = value;
  }
  return fields;
}

async function form(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded')
    throw new Failure('invalid_request');
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16384) throw new Failure('invalid_request');
  }
  return parameters(new URLSearchParams(raw));
}

function json(res: ServerResponse, value: object, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

// One owner, one active link per registered provider. All grants are local to
// this process and exclusively for the /releases/mcp audience.
export class DraftOAuth {
  readonly resource: string;
  private pins = new Map<string, { pin: string; until: number; attempts: number }>();
  private codes = new Map<string, OAuth.AuthorizationCode>();
  private tokens = new Map<string, OAuth.Token>();
  private grants = new Map<string, string>();
  private server: OAuth;

  constructor(
    private origin: string,
    private clients: Registration[],
    private onRevoke: (grant: string) => void,
  ) {
    this.resource = origin + '/releases/mcp';
    const model: OAuth.AuthorizationCodeModel & OAuth.RefreshTokenModel = {
      getClient: async (id, secret) => {
        const c = clients.find((c) => c.id === id);
        // The library passes null for the authorization step only. Token
        // exchange requires confidential client authentication even with PKCE.
        if (!c || (secret !== null && (!secret || !matches(c.secret, secret)))) return false;
        return { id, grants: ['authorization_code', 'refresh_token'], redirectUris: [c.callback] };
      },
      validateScope: async (_user, _client, scope) =>
        !scope || (scope.length === 1 && scope[0] === 'releases') ? ['releases'] : false,
      saveAuthorizationCode: async (code, client, user) => {
        if (user.grant !== this.grants.get(client.id)) return false;
        const saved = { ...code, client, user };
        this.codes.set(code.authorizationCode, saved);
        return saved;
      },
      getAuthorizationCode: async (key) => this.codes.get(key),
      revokeAuthorizationCode: async (code) => this.codes.delete(code.authorizationCode),
      saveToken: async (token, client, user) => {
        if (user.grant !== this.grants.get(client.id)) return false;
        const saved: OAuth.Token = { ...token, accessToken: token.accessToken, client, user };
        this.tokens.set(client.id, saved);
        return saved;
      },
      getAccessToken: async (key) => this.find(key),
      getRefreshToken: async (key) => {
        const t = [...this.tokens.values()].find((t) => t.refreshToken && matches(t.refreshToken, key));
        return t?.refreshToken ? { ...t, refreshToken: t.refreshToken } : false;
      },
      revokeToken: async (token) =>
        this.tokens.get(token.client.id)?.refreshToken === token.refreshToken &&
        this.tokens.delete(token.client.id),
    };
    this.server = new OAuth({
      model,
      requirePKCE: true,
      authorizationCodeLifetime: 90,
      accessTokenLifetime: 3600,
      refreshTokenLifetime: 30 * 86400,
      alwaysIssueNewRefreshToken: true,
    });
  }

  owner(action: 'link' | 'unlink', id: string) {
    if (!this.clients.some((c) => c.id === id)) throw new Failure('connector_not_configured');
    if (action === 'unlink') {
      this.revoke(id);
      return { disconnected: id };
    }
    const pin = randomBytes(6).toString('hex');
    this.pins.set(id, { pin, until: Date.now() + 300000, attempts: 0 });
    return { provider: id, connector: this.resource, ownerCode: pin, expiresInSeconds: 300 };
  }

  private revoke(id: string) {
    this.pins.delete(id);
    this.tokens.delete(id);
    const grant = this.grants.get(id);
    if (grant) this.onRevoke(grant);
    this.grants.delete(id);
    for (const [code, c] of this.codes) if (c.client.id === id) this.codes.delete(code);
  }

  private find(value: string) {
    return [...this.tokens.values()].find(
      (t) =>
        matches(t.accessToken, value) &&
        t.accessTokenExpiresAt &&
        t.accessTokenExpiresAt.getTime() > Date.now(),
    );
  }

  connected(id: unknown): string {
    if (id !== 'claude' && id !== 'gemini') throw new Failure('invalid_provider');
    const token = this.tokens.get(id);
    if (!token?.refreshTokenExpiresAt || token.refreshTokenExpiresAt.getTime() <= Date.now())
      throw new Failure('connector_not_linked', 409);
    return token.user.grant;
  }

  authenticate(req: IncomingMessage, res: ServerResponse): string | undefined {
    const value = /^Bearer ([^ ]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const t = value && this.find(value);
    if (t) return t.user.grant;
    res.setHeader(
      'WWW-Authenticate',
      `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/releases/mcp", scope="releases"`,
    );
    json(res, { error: 'invalid_token' }, 401);
  }

  async route(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = req.url?.split('?')[0];
    if (
      req.method === 'GET' &&
      (path === '/.well-known/oauth-protected-resource/releases/mcp' ||
        path === '/.well-known/oauth-protected-resource')
    ) {
      json(res, {
        resource: this.resource,
        authorization_servers: [this.origin],
        scopes_supported: ['releases'],
        bearer_methods_supported: ['header'],
      });
    } else if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      json(res, {
        issuer: this.origin,
        authorization_endpoint: this.origin + '/oauth/authorize',
        token_endpoint: this.origin + '/oauth/token',
        revocation_endpoint: this.origin + '/oauth/revoke',
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ['releases'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    } else if (path === '/oauth/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      await this.authorize(req, res);
    } else if (path === '/oauth/revoke' && req.method === 'POST') {
      const body = await form(req);
      const basic = req.headers.authorization?.match(/^Basic ([A-Za-z0-9+/]+=*)$/i);
      const client = this.clients.find((c) => {
        if (req.headers.authorization)
          return (
            !!basic &&
            !body.client_secret &&
            matches(Buffer.from(basic[1], 'base64').toString(), c.id + ':' + c.secret)
          );
        return body.client_id === c.id && !!body.client_secret && matches(c.secret, body.client_secret);
      });
      if (!client) {
        json(res, { error: 'invalid_client' }, 401);
        return true;
      }
      if (!body.token) {
        json(res, { error: 'invalid_request' }, 400);
        return true;
      }
      const token = this.tokens.get(client.id);
      if (
        token &&
        (matches(token.accessToken, body.token) ||
          (token.refreshToken && matches(token.refreshToken, body.token)))
      ) {
        this.revoke(client.id);
      }
      json(res, {});
    } else if (path === '/oauth/token' && req.method === 'POST') {
      await this.token(req, res);
    } else return false;
    return true;
  }

  private async authorize(req: IncomingMessage, res: ServerResponse) {
    const query = parameters(new URLSearchParams(req.url!.split('?').slice(1).join('?')));
    const client = this.clients.find((c) => c.id === query.client_id);
    if (
      query.response_type !== 'code' ||
      !query.state ||
      query.state.length > 2048 ||
      query.code_challenge_method !== 'S256' ||
      !/^[\w-]{43}$/.test(query.code_challenge ?? '') ||
      (query.scope !== undefined && query.scope !== 'releases') ||
      (query.resource !== undefined && query.resource !== this.resource)
    )
      throw new Failure('invalid_request');
    // Google may assign the callback only when the user starts linking. Show
    // the candidate in plain text without registering it or issuing a grant.
    if (
      !client &&
      req.method === 'GET' &&
      query.client_id === 'gemini' &&
      googleCallback(query.redirect_uri)
    ) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        [
          'Gemini is not connected.',
          'Only continue if you just started setup in your own Gemini settings.',
          'Verify this proposed Google callback before adding it to your companion configuration.',
          'CLC_GEMINI_REDIRECT_URI=' + query.redirect_uri,
          'Set CLC_GEMINI_CLIENT_SECRET in the companion service, redeploy and restart linking in Gemini.',
          'Never share this page URL or enter your Google credentials here.',
        ].join('\n\n'),
      );
      return;
    }
    if (!client || query.redirect_uri !== client.callback) throw new Failure('invalid_request');
    if (req.method === 'GET') {
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${client.callback}`,
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect release drafts</title><style>body{font:16px/1.55 system-ui;max-width:32rem;margin:8vh auto;padding:1rem;color:#153b35}input,button{display:block;font:inherit;padding:.6rem;margin:.7rem 0;max-width:90%}button{background:#185d4c;color:white;border:none;border-radius:6px}</style>
<h1>Connect ${client.id === 'claude' ? 'Claude' : 'Gemini'}?</h1>
<p>This connector may read release changes you share with it and return drafts for review. It cannot publish or use Codex. Connecting replaces your previous link for this provider.</p>
<p>Continue only if you started this request in your own chat account. Run <code>./run.sh dokploy link ${client.id}</code> on your companion. Never enter a provider password here.</p>
<form method="post"><label>Companion owner code<input name="pin" type="password" autocomplete="off" required maxlength="12"></label>
<button>Allow release drafts</button></form><p>Close this page to decline.</p></html>`);
      return;
    }
    if (req.headers.origin !== this.origin) throw new Failure('invalid_origin', 403);
    const { pin } = await form(req);
    const pending = this.pins.get(client.id);
    if (
      !pending ||
      pending.until <= Date.now() ||
      ++pending.attempts > 5 ||
      !pin ||
      !matches(pending.pin, pin.trim())
    )
      throw new Failure('invalid_owner_code', 403);
    this.revoke(client.id);
    const grant = random();
    this.grants.set(client.id, grant);
    const response = new OAuth.Response();
    await this.server.authorize(new OAuth.Request({ method: 'GET', headers: {}, query }), response, {
      authenticateHandler: { handle: async () => ({ grant }) },
    });
    const target = new URL(response.get('location'));
    target.searchParams.set('iss', this.origin);
    res.writeHead(303, { Location: target.href });
    res.end();
  }

  private async token(req: IncomingMessage, res: ServerResponse) {
    const body = await form(req);
    if (
      (body.resource !== undefined && body.resource !== this.resource) ||
      !['authorization_code', 'refresh_token'].includes(body.grant_type) ||
      (req.headers.authorization && body.client_secret !== undefined)
    ) {
      json(res, { error: 'invalid_request' }, 400);
      return;
    }
    const response = new OAuth.Response();
    try {
      await this.server.token(
        new OAuth.Request({ method: 'POST', headers: req.headers, query: {}, body }),
        response,
      );
      json(res, response.body);
    } catch (e) {
      const status = e instanceof OAuth.OAuthError && e.code === 401 ? 401 : 400;
      if (status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="companion"');
      json(res, { error: e instanceof OAuth.OAuthError ? e.name : 'invalid_request' }, status);
    }
  }
}
