# Claude and Gemini release drafts

The companion lets your own chat fetch changes you approve and return a draft. You ask for the draft in the official chat and approve the return there. Build Hub displays the suggestion for review. Neither connector can start a chat, access a repository, run Codex, submit a build or publish.

## Check availability first

Use one private companion per person. Enable only the providers you use. You need a public HTTPS hostname you control, permission to share the changes, and an account that supports a personal remote MCP connector with OAuth.

- [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) must be enabled for your account. Check workspace restrictions before connecting.
- [Gemini custom apps](https://support.google.com/gemini/answer/17209137?hl=en) currently require a personal Google account with History enabled, age 18 or older, English and a US location. Add the app on the web. If unavailable, leave Gemini disabled.

Use only the provider’s supported interface. Check current plan, organization and data-sharing rules, [Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), [Claude credential policy](https://code.claude.com/docs/en/legal-and-compliance) and [Google Terms](https://policies.google.com/terms). Availability can change. This implementation does not represent provider approval or a guarantee of compliance.

## Set up a personal connector

1. Follow [Dokploy HTTPS setup](DOKPLOY.md). The companion must be reachable by the provider over HTTPS. Restrict administrative access and keep request bodies, query strings and authorization headers out of proxy logs. Set these service variables, replacing the example hostname.

   ```sh
   CLC_PUBLIC_ORIGIN=https://companion.example.com
   CLC_DRAFT_MCP=1
   ```

2. Register the provider as an OAuth client of **your companion**. Generate a different secret with `openssl rand -hex 32` for each provider. Store it in the deployment’s secret settings. Leave unused providers unset.

   | Chat | Client ID | Companion configuration |
   |---|---|---|
   | Claude | `claude` | `CLC_CLAUDE_CLIENT_SECRET`. The callback is fixed to `https://claude.ai/api/mcp/auth_callback`. |
   | Gemini | `gemini` | `CLC_GEMINI_CLIENT_SECRET` and `CLC_GEMINI_REDIRECT_URI`. Use the exact [Google production callback](https://developers.google.com/connected-apps/mcp/oauth) for your connection under `https://oauth-redirect.googleusercontent.com/r/` or `/a/`. No wildcards. |

   If you do not know the Google callback, start setup with only the HTTPS origin and MCP flag, plus Claude if used. In the official Gemini setup, use the client ID and secret from above. The companion will show a proposed `CLC_GEMINI_REDIRECT_URI` and decline the initial connection. Verify the callback against Google’s documentation. Set the verified value and the Gemini secret in your service, redeploy and start linking again. Never share the full URL. If you cannot verify the exact callback, leave Gemini off. Redeploy after setting the variables.

3. In your official chat settings, add `https://companion.example.com/releases/mcp` with your hostname. In Claude select **OAuth** and **Your own OAuth client**. In Gemini use **Connected Apps → Custom apps → Advanced features**. Supply the matching client ID and secret from step 2. The scope is `releases`. These are companion connector credentials. They do not grant access to a model. Never supply a model API key, account password, browser cookie or subscription token.

4. When redirected to **your own HTTPS companion**, check the hostname and provider. Generate a one-use owner code in the running companion container, substituting `gemini` when appropriate.

   ```sh
   node /app/dist/src/cli.js link claude
   ```

   Alternatively run `./run.sh dokploy link claude` on the host with `CLC_PUBLIC_ORIGIN` set for that deployment. Enter `ownerCode` only on the companion’s consent screen within five minutes. Choose **Allow release drafts**. Only approve requests you initiated in your own account. Repeat separately for each provider.

5. In Build Hub, set `CODEX_COMPANION_ORIGINS` to the exact companion HTTPS origin and restart the dashboard. Choose **Generate with AI** beside **What’s New**, then **Claude in chat** or **Gemini in chat**. For the demo select the chat in the mode selector.

6. Pair the browser tab. In the companion container, substitute the exact origin where the browser app runs. For the demo use the demo’s origin.

   ```sh
   node /app/dist/src/cli.js pair https://build.example.com 'Release drafts' --returns-only
   ```

   Enter the pairing code only in the browser pairing field within two minutes. Build Hub pairs on the first share. This restricted session cannot use Codex or manage its account. It lasts up to eight hours in tab memory. Reloading requires a new pairing code.

## Draft a release

Review the changes, remove anything private and choose **Share changes with Claude** or **Share changes with Gemini**. Only the visible changes are shared. Keep the panel open. Open the linked chat, enable the connector and ask “Draft my pending release notes and return them to Build Hub.” Confirm the tool requests in chat. You can use the connector name in your request if needed.

Build Hub checks the companion automatically. Read the suggestion, choose **Preview draft**, then **Use draft** or **Replace my notes**. Submission to Apple is separate. In the demo, enter changes and select **Share release changes** to test the same exchange.

Only one release can be pending per provider. Cancel it in the panel or wait up to ten minutes. The chat may retain anything it has already read under the provider’s policies. Treat changes and drafts as untrusted text.

## Disconnect

**Disconnect tab** ends the browser pairing. To remove the provider link, run `node /app/dist/src/cli.js unlink claude` or `unlink gemini` in the companion container and remove the connector in chat settings. Replacing or revoking a link clears its pending changes. Restarting clears all links, pairings and requests. Reconnect and pair again afterwards. Remove the environment settings and restart to disable the feature.

## Manual alternatives

**Use chat manually** works without a connector, pairing or model API key. Copy the prompt, open your chat, send it yourself and paste the reply to review. The browser opens a fixed provider URL. It does not read your clipboard or inspect chat tabs.

The older write-only connector at `/mcp` is also enabled by `CLC_DRAFT_MCP=1`. It has no read tools. If your provider supports it, add that separate URL without authentication and use **Prepare one-time return** before copying. Anyone holding the code in the prompt can suggest one draft for up to ten minutes. Never send owner codes, pairing codes, client secrets or session tokens in a chat.
