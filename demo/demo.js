import { CompanionClient, prepareChat } from '/client/index.js';

const $ = (id) => document.getElementById(id);
const remote = location.protocol === 'https:';
const client = new CompanionClient(location.origin, { transport: remote ? 'remote-https' : 'loopback' });
if (remote) {
  document.querySelector('.local-label').textContent = 'PERSONAL SERVER';
  document.querySelector('.intro .eyebrow').textContent = 'YOUR SERVER · YOUR SESSION';
  $('connectionNote').textContent = 'Pairing authorizes this browser to use your personal server. It is separate from signing in to Codex.';
  document.title = 'Codex Local Companion · Personal server';
}
let session = null;
let activeController = null;
let availableModels = [];
let accountStatus = null;

function showError(message) { $('connectionError').textContent = message; $('connectionError').hidden = false; }
function clearError() { $('connectionError').textContent = ''; $('connectionError').hidden = true; }
function setConnected(value) {
  $('createReturn').disabled = !value;
  $('shareRelease').disabled = !value || !session?.returnsOnly;
  if (!value) stopReturn();
  $('pairingView').hidden = value; $('connectedView').hidden = !value;
  $('connectionState').textContent = value ? 'Connected' : 'Not connected';
  $('connectionState').className = `badge ${value ? 'online' : 'offline'}`;
  $('loginButton').disabled = !value;
  $('refreshButton').disabled = !value;
  $('logoutButton').disabled = !value;
  $('prompt').disabled = !value; $('modelSelect').disabled = !value; $('effortSelect').disabled = !value;
  $('generateButton').disabled = !value;
}
function announce(text, error = false) { $('generationMessage').textContent = text; $('generationMessage').className = `message${error ? ' error' : ''}`; $('generationMessage').hidden = !text; }

async function refreshStatus() {
  const status = await client.status();
  accountStatus = status;
  $('generateButton').disabled = !session || !status.authenticated || !status.inferenceEnabled;
  if (status.authenticated) { $('userCode').textContent = ''; $('loginDetails').hidden = true; }
  $('loginButton').disabled = !session?.accountAdmin || status.authenticated;
  $('logoutButton').disabled = !session?.accountAdmin || !status.authenticated;
  $('accountState').textContent = status.authenticated ? 'Signed in' : 'Signed out';
  $('accountState').className = `badge ${status.authenticated ? 'online' : 'offline'}`;
  $('accountSummary').textContent = status.authenticated
    ? `${status.authMode || 'Codex'}${status.planType ? ` · ${status.planType}` : ''} · Runtime ${status.runtimeVersion}`
    : `No Codex account session · Runtime ${status.runtimeVersion}`;
  return status;
}

function updateEfforts() {
  const model = availableModels.find((item) => item.model === $('modelSelect').value);
  const select = $('effortSelect'); select.replaceChildren();
  for (const item of model?.supportedReasoningEfforts ?? []) {
    const option = document.createElement('option'); option.value = item.reasoningEffort;
    option.textContent = item.description ? `${item.reasoningEffort} — ${item.description}` : item.reasoningEffort;
    select.append(option);
  }
  if (model) select.value = model.defaultReasoningEffort;
  select.disabled = !model;
}

async function loadModels() {
  availableModels = await client.models();
  const select = $('modelSelect'); select.replaceChildren();
  for (const item of availableModels) {
    const option = document.createElement('option'); option.value = item.model; option.textContent = item.displayName || item.model;
    select.append(option);
  }
  if (availableModels.length) { select.value = availableModels[0].model; updateEfforts(); }
}

$('pairButton').addEventListener('click', async () => {
  clearError(); $('pairButton').disabled = true;
  try {
    const paired = await client.pair($('pairCode').value.trim());
    $('pairCode').value = '';
    session = paired.session; $('sessionName').textContent = session.name;
    $('sessionMeta').textContent = `${session.origin} · Expires ${new Date(session.expiresAt).toLocaleString()}`;
    setConnected(true);
    if (session.returnsOnly && $('mode').value === 'codex') $('mode').value = 'claude';
    selectMode();
  } catch (error) { showError(`Could not pair: ${error.code || 'connection_error'}`); }
  finally { $('pairButton').disabled = false; }
});

$('modelSelect').addEventListener('change', updateEfforts);
$('refreshButton').addEventListener('click', () => refreshStatus().catch(error => showError(error.code || 'connection_error')));
$('logoutButton').addEventListener('click', async () => {
  try { activeController?.abort(); await client.logout(); await refreshStatus(); }
  catch (error) { showError(error.code || 'signout_failed'); }
});
$('disconnectButton').addEventListener('click', async () => {
  clearError(); $('disconnectButton').disabled = true;
  activeController?.abort();
  stopReturn();
  try { await client.disconnect(); }
  catch (error) { showError(`Disconnect failed: ${error.code || 'connection_error'}`); }
  finally {
    $('pairCode').value = ''; $('userCode').textContent = ''; $('loginDetails').hidden = true;
    session = null; accountStatus = null; availableModels = []; setConnected(false); selectMode(); $('disconnectButton').disabled = false;
  }
});

$('loginButton').addEventListener('click', async () => {
  clearError(); $('loginButton').disabled = true;
  try {
    const login = await client.login();
    $('verificationLink').href = login.verificationUrl; $('verificationLink').textContent = login.verificationUrl;
    $('userCode').textContent = login.userCode; $('loginDetails').hidden = false;
  } catch (error) { showError(`Sign-in could not start: ${error.code || 'request_failed'}`); }
  finally { $('loginButton').disabled = false; }
});

$('generateButton').addEventListener('click', async () => {
  $('resultCard').hidden = true; announce('Working…');
  activeController = new AbortController(); $('cancelButton').hidden = false; $('generateButton').disabled = true;
  try {
    const result = await client.generate({
      instructions: $('prompt').value,
      messages: [{ role: 'user', content: $('prompt').value }],
      model: $('modelSelect').value, effort: $('effortSelect').value,
      outputSchema: { type: 'object', properties: { draft: { type: 'string' } }, required: ['draft'], additionalProperties: false },
      signal: activeController.signal,
    });
    if (result.state === 'completed') {
      const value = result.result?.data && typeof result.result.data === 'object' && 'draft' in result.result.data
        ? result.result.data.draft : result.result?.text;
      $('resultText').textContent = typeof value === 'string' ? value : JSON.stringify(value ?? '', null, 2);
      $('resultCard').hidden = false; announce('Draft ready.');
    } else if (result.state === 'failed') announce(`Generation failed: ${result.error?.code || 'unknown_error'}`, true);
    else announce(`Generation ${result.state}.`);
  } catch (error) {
    if (error.name === 'AbortError') announce('Generation cancelled.');
    else announce(`Generation failed: ${error.code || 'connection_error'}`, true);
  } finally { activeController = null; $('cancelButton').hidden = true; $('generateButton').disabled = !session || !accountStatus?.authenticated || !accountStatus?.inferenceEnabled; }
});
$('cancelButton').addEventListener('click', () => activeController?.abort());

let ticket = null;
let waiting = false;
let timer;
let requestId = 0;
function chatStatus(text) {
  $('chatMessage').textContent = text;
  $('chatMessage').hidden = !text;
}
function stopReturn() {
  requestId++;
  clearTimeout(timer);
  if (ticket) void client.cancelDraftReturn(ticket.id).catch(() => {});
  ticket = null;
  waiting = false;
  $('cancelReturn').hidden = true;
  $('legacyOptions').hidden = false;
  $('shareOptions').hidden = false;
  $('copyChat').hidden = false;
  $('chatPrompt').readOnly = false;
  $('manualCopy').value = '';
  $('manualCopy').hidden = true;
}
function selectMode() {
  stopReturn();
  const mode = $('mode').value;
  const chat = mode !== 'codex';
  $('chat').hidden = !chat;
  $('account').hidden = chat || !!session?.returnsOnly;
  if (chat && session?.returnsOnly) clearError();
  if (!chat && session) {
    if (session.returnsOnly) showError('Disconnect this return-only pairing before using Codex.');
    else Promise.all([refreshStatus(), loadModels()]).catch(() => showError('Could not load Codex status.'));
  }
  $('connection').hidden = chat && !remote;
  document.querySelector('.generation').hidden = chat || !!session?.returnsOnly;
  $('connector').hidden = !remote;
  $('releaseUrl').textContent = location.origin + '/releases/mcp';
  $('mcpUrl').textContent = location.origin + '/mcp';
  if (chat) {
    const app = prepareChat(mode, '');
    $('openChat').href = app.url;
    $('openChat').textContent = 'Open ' + app.name + ' ↗';
  }
  chatStatus('');
}
$('mode').addEventListener('change', selectMode);
selectMode();

async function checkReturn(current) {
  if (ticket !== current) return;
  try {
    const draft = await client.readDraftReturn(current.id);
    if (ticket !== current) return;
    if (draft === null) {
      timer = setTimeout(() => checkReturn(current), 3000);
      return;
    }
    stopReturn();
    $('chatReply').value = draft;
    chatStatus('A suggestion arrived. Check the text before using it.');
  } catch {
    if (ticket !== current) return;
    stopReturn();
    chatStatus('Return expired or unavailable. Paste the reply below.');
  }
}
$('createReturn').addEventListener('click', () => startReturn(false));
$('shareRelease').addEventListener('click', () => startReturn(true));
async function startReturn(share) {
  if (!$('chatPrompt').value.trim()) return chatStatus('Enter a prompt first.');
  if ($('chatReply').value) return chatStatus('Save and clear the previous reply first.');
  if (!session || waiting) return;
  waiting = true;
  const id = ++requestId;
  $('legacyOptions').hidden = true;
  $('shareOptions').hidden = true;
  $('copyChat').hidden = share;
  $('manualCopy').hidden = true;
  $('cancelReturn').hidden = false;
  $('chatPrompt').readOnly = true;
  try {
    const current = share ? await client.shareRelease($('mode').value, $('chatPrompt').value) : await client.createDraftReturn();
    if (requestId !== id) {
      void client.cancelDraftReturn(current.id).catch(() => {});
      return;
    }
    ticket = current;
    chatStatus(share ? 'Open the linked chat and ask it to draft your pending release notes. Confirm the return there. Your suggestion will appear here.' : 'Ready. Copy the prompt with its return code, then send it in your chat.');
    void checkReturn(current);
  } catch {
    if (requestId !== id) return;
    stopReturn();
    chatStatus(share ? 'Check the OAuth connection, pending release and 12,000 character limit. You can still paste a reply.' : 'Check pairing and CLC_DRAFT_MCP on your HTTPS companion. You can still paste a reply.');
  }
}
$('cancelReturn').addEventListener('click', () => { stopReturn(); chatStatus('Return cancelled.'); });
$('chatReply').addEventListener('input', () => { if (waiting) { stopReturn(); chatStatus('Using your pasted draft.'); } });
$('chatPrompt').addEventListener('input', () => { $('manualCopy').hidden = true; chatStatus(''); });
$('copyChat').addEventListener('click', async () => {
  if (!$('chatPrompt').value.trim()) return chatStatus('Enter a prompt first.');
  if (waiting && !ticket) return chatStatus('Wait for your return code.');
  const {prompt} = prepareChat($('mode').value, $('chatPrompt').value, ticket);
  try { await navigator.clipboard.writeText(prompt); chatStatus('Copied. Paste and send in your chat.'); }
  catch { $('manualCopy').hidden = false; $('manualCopy').value = prompt; $('manualCopy').select(); }
});
$('copyReply').addEventListener('click', async () => {
  if (!$('chatReply').value.trim()) return chatStatus('Paste or receive a reply first.');
  try { await navigator.clipboard.writeText($('chatReply').value); chatStatus('Draft copied.'); }
  catch { $('chatReply').select(); chatStatus('Copy the selected text manually.'); }
});
