'use strict';
const $ = id => document.getElementById(id);
const notice = text => { $('notice').textContent = text ?? ''; };

async function api(path, options) {
  const response = await fetch(path, options);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!response.ok || (body && body.ok === false)) {
    const error = body?.error ?? {};
    throw new Error((error.code ? error.code + ': ' : '') + (error.message ?? '请求失败'));
  }
  return body;
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let lastStatus = null;

async function loadSettings() {
  const settings = await api('/api/settings');
  $('engineDir').value = settings.engineDir ?? '';
  $('projectDir').value = settings.projectDir ?? '';
  $('engineState').textContent = settings.engineReady ? '引擎就绪' : '引擎未就绪';
  $('engineState').className = 'pill ' + (settings.engineReady ? 'done' : 'blocked');
  $('projectState').textContent = settings.projectDir ? '项目：' + settings.projectDir : '未选择项目';
  if (settings.engineError) notice('引擎错误：' + settings.engineError.message);
  return settings;
}

function renderStatus(status) {
  lastStatus = status;
  $('budget').textContent = `阶段 ${status.stage} · 修订 ${status.revision} · 预估花费 ${status.estimatedCost} / 上限 ${status.budgetCap} · 素材 ${status.assetCount} 件`
    + (status.blocker ? ` · 阻塞 ${status.blocker}` : '');
  const steps = $('steps');
  steps.textContent = '';
  for (const step of status.stepsSnapshot ?? []) {
    const item = document.createElement('li');
    item.innerHTML = '<span class="pill ' + step.status + '">' + step.status + '</span> ';
    item.append(step.title + (step.shotId ? '（' + step.shotId + '）' : ''));
    steps.append(item);
  }
}

async function refresh() {
  try {
    await loadSettings();
    if (!$('projectDir').value) return;
    const { result } = await post('/api/operation', { command: 'status' });
    renderStatus(result);
    const next = await post('/api/operation', { command: 'next' });
    $('nextBox').textContent = JSON.stringify(next.result, null, 2).slice(0, 4000);
    await loadMedia();
    await loadScript();
  } catch (error) { notice(error.message); }
}

async function loadMedia() {
  const { assets } = await api('/api/assets');
  const box = $('media');
  box.textContent = '';
  for (const asset of assets) {
    const figure = document.createElement('figure');
    const src = '/api/media?assetId=' + encodeURIComponent(asset.id);
    const kind = String(asset.kind ?? '');
    let node;
    if (/video/.test(kind) || /\.(mp4|mov|webm)$/i.test(asset.localPath)) { node = document.createElement('video'); node.controls = true; node.preload = 'metadata'; }
    else if (/audio|music|voice|tts|bgm/.test(kind) || /\.(mp3|wav|m4a|aac|flac)$/i.test(asset.localPath)) { node = document.createElement('audio'); node.controls = true; node.preload = 'metadata'; }
    else { node = document.createElement('img'); node.loading = 'lazy'; node.alt = asset.id; }
    node.src = src;
    figure.append(node);
    const caption = document.createElement('figcaption');
    caption.textContent = asset.id + ' · ' + kind + ' · ' + asset.localPath;
    figure.append(caption);
    box.append(figure);
  }
  if (!assets.length) box.innerHTML = '<p class="muted">项目还没有登记素材。</p>';
}

async function loadScript() {
  try {
    const response = await fetch('/api/script');
    $('scriptDoc').textContent = response.ok ? await response.text() : '当前项目没有 script.md';
  } catch { $('scriptDoc').textContent = '读取失败'; }
}

function decisionPayload(type) {
  if (type === 'approve_shot') return { type, in: Number($('trimIn').value), out: Number($('trimOut').value) };
  if (type === 'reject_shot') return { type, feedback: $('rejectFeedback').value.trim() };
  return { type };
}

async function run(command, args) {
  try {
    const { result } = await post('/api/operation', { command, args });
    notice('已完成：' + command);
    if (result?.stage) renderStatus(result);
    return result;
  } catch (error) { notice(error.message); return null; }
}

document.addEventListener('click', async event => {
  const target = event.target.closest('button');
  if (!target) return;
  const decision = target.dataset.decision;
  try {
    if (target.id === 'saveEngine') { await post('/api/settings', { engineDir: $('engineDir').value }); notice('引擎目录已更新'); await refresh(); }
    else if (target.id === 'switchProject') { await post('/api/settings', { projectDir: $('projectDir').value }); notice('已切换项目'); await refresh(); }
    else if (target.id === 'refresh') await refresh();
    else if (target.id === 'createProject') {
      await run('project-init', {
        projectDir: $('newDir').value.trim(),
        project: {
          project_id: $('newId').value.trim(), title: $('newTitle').value.trim() || undefined,
          brief: $('newBrief').value.trim() || undefined, resolution: $('newResolution').value,
          aspectRatio: $('newRatio').value, budgetCap: Number($('newBudget').value), initMode: 'm4_default',
        },
        sourceBrief: $('newBrief').value.trim() || undefined,
      });
      await refresh();
    } else if (target.id === 'importScript') {
      const text = $('scriptText').value.trim();
      if (!text) return notice('请先粘贴剧本');
      let script;
      try { script = JSON.parse(text); }
      catch { const response = await fetch('/api/operation', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'import-script', args: { script: text } }) });
        const body = await response.json();
        if (!response.ok || body.ok === false) throw new Error(body.error?.message ?? '导入失败');
        notice('已导入剧本'); await refresh(); return; }
      await run('import-script', { script });
      await refresh();
    } else if (target.id === 'runWorkers') {
      await post('/api/run-workers', {});
      notice('后台步骤已启动');
      await pollJob();
    } else if (target.id === 'toChat') {
      const api = window.miniapp;
      if (!api?.host?.composer?.append) return notice('当前宿主不支持把内容加入聊天输入框');
      const context = { projectDir: $('projectDir').value, status: lastStatus };
      await api.host.composer.append('视频项目上下文：\n' + JSON.stringify(context, null, 2));
      notice('已加入聊天输入框，发送仍由你确认');
    } else if (decision) { await run('human-decide', { decision: decisionPayload(decision) }); await refresh(); }
  } catch (error) { notice(error.message); }
});

async function pollJob() {
  const job = await api('/api/job');
  if (!job) return;
  $('job').textContent = job.status === 'running' ? '后台步骤运行中…' : job.status + (job.error ? '：' + job.error.message : '');
  if (job.status === 'running') {
    setTimeout(() => { void pollJob().catch(error => notice(error.message)); }, 2000);
    return;
  }
  await refresh();
}

refresh();
