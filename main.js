"use strict";

const byId = id => document.getElementById(id);
const canvas = byId("pixel-canvas");
const overlay = byId("overlay-canvas");
const stage = byId("stage");
const picture = byId("picture");
const emptyState = byId("empty-state");
const blockGuide = byId("block-guide");
const blockCells = [...blockGuide.children];
const blockProgress = byId("block-progress");
const scanFx = byId("scan-fx");
const videoCanvas = document.createElement("canvas");
const videoContext = videoCanvas.getContext("2d");
const stageMessage = byId("stage-message");
const status = byId("status");
const presets = [...document.querySelectorAll("[data-preset]")];
const resolutions = [...document.querySelectorAll('[name="resolution"]')];
const animationModes = [...document.querySelectorAll('[name="animation-mode"]')];
const blockMode = animationModes.find(input => input.value === "blocks");
const scanMode = animationModes.find(input => input.value === "scan");
const panelInputs = [...byId("controls").querySelectorAll("input, select, button")];
const presetNames = { landscape: "暖色山景", stars: "紫色星空", gradient: "多色渐变" };
const metrics = {
  size: byId("metric-size"),
  pixels: byId("metric-count"),
  swaps: byId("metric-swaps"),
  score: byId("metric-score"),
  fps: byId("metric-fps"),
};
const inputs = Object.fromEntries(
  ["progress", "overlay", "alpha", "swirl", "background", "particles", "optimization-mode"].map(id => [id, byId(id)]),
);
const actions = Object.fromEntries(
  ["play", "replay", "pause-engine", "reset-engine", "export-frame", "export-final", "export-video"].map(id => [id, byId(id)]),
);
const FLOW_MS = 8_000;
const BLOCK_MS = 15_000;
const SCAN_MS = 14_000;
const SCAN_MOVE_WINDOW = 3_000 / SCAN_MS;
const BLOCK_COUNT = 8;
const GRID_BLOCKS = 16;
const animationDuration = () => blockMode.checked ? BLOCK_MS : scanMode.checked ? SCAN_MS : FLOW_MS;
const integer = new Intl.NumberFormat("zh-CN");
const compatibleFormats = listVideoFormats();
const videoFormat = byId("video-format");
const videoDialog = byId("video-dialog");
const notice = byId("notice");

let renderer, worker, noticeTimer, alphaTimer, frame;
let source;
let targetOverride = null;
let width = 0;
let height = 0;
let progress = 0;
let desiredProgress = 0;
let playing = false;
let playTime;
let ready = false;
let paused = false;
let optimized = false;
let recording = null;
let positions;
let blockPlayback;
let blockPending = false;
let flowSimilarity;
let scanPlayback;
let scanPending = false;
let dropRequest;
let fpsWindow = 0;
let fpsFrames = 0;
let pngSequence = 0;
const pngRequests = new Map();

function setStatus(text, kind = "") {
  status.textContent = text;
  status.dataset.kind = kind;
}

function showNotice(text) {
  clearTimeout(noticeTimer);
  notice.textContent = text;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}

function sliderFill(input) {
  input.style.setProperty("--fill", `${100 * (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min))}%`);
}

function setProgress(value) {
  progress = Math.max(0, Math.min(1, value));
  inputs.progress.value = Math.round(progress * 1000);
  byId("progress-value").textContent = `${Math.round(progress * 100)}%`;
  sliderFill(inputs.progress);
}

function setPlaying(value) {
  playing = value;
  playTime = undefined;
  actions.play.textContent = value ? "暂停精化" : progress === 1 ? "再次精化" : progress > 0 ? "继续精化" : "开始精化";
  if (value) {
    setStatus("AI 精化中", "active");
    requestPaint();
  } else if (ready) {
    setStatus(progress === 1 ? "精化完成" : progress > 0 ? "预览已暂停" : "可以开始精化", "ready");
  }
}

function syncControls() {
  const locked = Boolean(recording);
  const canPreview = ready && (blockMode.checked ? Boolean(blockPlayback)
    : scanMode.checked ? Boolean(scanPlayback)
      : inputs["optimization-mode"].value === "live" || optimized);
  for (const element of panelInputs) element.disabled = locked;
  byId("upload-mobile").disabled = locked;
  byId("upload-initial").disabled = locked;
  actions.play.disabled = locked || !canPreview;
  actions.replay.disabled = locked || !canPreview;
  inputs.progress.disabled = locked || !canPreview;
  inputs.overlay.disabled = locked || !width;
  actions["pause-engine"].disabled = locked || !width || optimized;
  actions["reset-engine"].disabled = locked || !width;
  actions["export-frame"].disabled = locked || !width;
  actions["export-final"].disabled = locked || !canPreview;
  actions["export-video"].disabled = locked || !canPreview || !compatibleFormats.length;
  actions["export-video"].title = compatibleFormats.length ? "录制精化过程" : "当前浏览器不支持画布视频录制";
  actions["export-video"].textContent = locked ? "录制中…" : "导出视频";
  actions["pause-engine"].textContent = paused ? "继续优化" : "暂停优化";
}

function fitPicture() {
  if (!width || !renderer) return;
  const fit = Math.max(0.01, Math.min((stage.clientWidth - 28) / width, (stage.clientHeight - 28) / height));
  picture.style.width = `${width * fit}px`;
  picture.style.height = `${height * fit}px`;
  // Build an integer raster grid and cap preview fill rate at about two million fragments.
  const maxScale = Math.max(1, Math.floor(Math.sqrt(2_000_000 / (width * height))));
  const desired = Math.max(1, Math.round(fit * window.devicePixelRatio));
  renderer.setScale(recording ? 1 : Math.min(3, maxScale, desired));
  requestPaint();
}

function draw(background = null) {
  const swirl = Number(inputs.swirl.value) / 100;
  const dots = inputs.particles.value === "dots";
  if (scanMode.checked && scanPlayback) {
    byId("picture").classList.add("scan-mode");
    blockGuide.hidden = blockProgress.hidden = true;
    renderer.draw(progress, swirl, dots, background, false, true);
    drawScanArcs(progress);
    return;
  }
  byId("picture").classList.remove("scan-mode");
  scanFx.getContext("2d").clearRect(0, 0, scanFx.width, scanFx.height);
  const inBlocks = blockMode.checked && blockPlayback && progress > 0;
  const showGuide = inBlocks && progress < 1 && !recording;
  blockGuide.hidden = blockProgress.hidden = !showGuide;
  if (!inBlocks) {
    renderer.draw(progress, swirl, dots, background);
    return;
  }
  const phase = progress * BLOCK_COUNT;
  const step = Math.min(BLOCK_COUNT - 1, Math.floor(phase));
  const timeline = blockPlayback.timeline;
  if (showGuide && blockGuide.dataset.step !== String(step)) {
    const pair = [step, GRID_BLOCKS - 1 - step];
    pair.forEach((block, index) => {
      const col = block % 4;
      const row = Math.floor(block / 4);
      const left = Math.floor(col * width / 4);
      const top = Math.floor(row * height / 4);
      const right = Math.floor((col + 1) * width / 4);
      const bottom = Math.floor((row + 1) * height / 4);
      const cell = blockCells[index];
      cell.style.left = `${100 * left / width}%`;
      cell.style.top = `${100 * top / height}%`;
      cell.style.width = `${100 * (right - left) / width}%`;
      cell.style.height = `${100 * (bottom - top) / height}%`;
      cell.style.setProperty("--block-delay", `${index * 150}ms`);
    });
    blockGuide.dataset.step = step;
    blockProgress.textContent = `第 ${step + 1} / ${BLOCK_COUNT} 组`;
  }
  timeline.stage(step, renderer);
  renderer.draw(phase - step, swirl * 0.65, dots, background, true);
}

function showSimilarity() {
  metrics.score.textContent = flowSimilarity === undefined ? "—" : `${(flowSimilarity * 100).toFixed(1)}%`;
}

function prepareBlocks() {
  if (!worker || !blockMode.checked || !positions || !optimized || blockPlayback || blockPending) return;
  blockPending = true;
  setStatus("编排区块路径", "active");
  const snapshot = positions.slice();
  worker.postMessage({ type: "block-plan", positions: snapshot }, [snapshot.buffer]);
}

function prepareScan() {
  if (!worker || !scanMode.checked || !positions || !optimized || scanPlayback || scanPending) return;
  scanPending = true;
  setStatus("生成逐行扫描路径", "active");
  const snapshot = positions.slice();
  worker.postMessage({ type: "scan-plan", positions: snapshot, motionWindow: SCAN_MOVE_WINDOW }, [snapshot.buffer]);
}

function drawScanArcs(progressValue) {
  const context = scanFx.getContext("2d");
  context.clearRect(0, 0, scanFx.width, scanFx.height);
  if (!scanPlayback || progressValue <= 0 || progressValue >= 1) return;
  const { pairs, pairStages, stages, positions: targets } = scanPlayback;
  const trailSpan = SCAN_MOVE_WINDOW;
  let low = 0;
  let high = pairStages.length;
  const startAt = progressValue - trailSpan;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (pairStages[middle] < startAt) low = middle + 1;
    else high = middle;
  }
  const first = low;
  low = first;
  high = pairStages.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (pairStages[middle] <= progressValue) low = middle + 1;
    else high = middle;
  }
  const active = low - first;
  const scaleX = scanFx.width;
  const scaleY = scanFx.height;
  const scanProgress = Math.min(1, progressValue / (1 - SCAN_MOVE_WINDOW));
  const scanPixel = Math.min(width * height - 1, Math.floor(scanProgress * width * height));
  const scanX = ((scanPixel % width) + 1) / width * scaleX;
  const scanY = (Math.floor(scanPixel / width) + 0.5) / height * scaleY;
  const beam = context.createLinearGradient(0, scanY, scanX, scanY);
  beam.addColorStop(0, "rgba(105, 226, 255, 0.06)");
  beam.addColorStop(1, "rgba(174, 247, 255, 0.78)");
  context.strokeStyle = beam;
  context.lineWidth = Math.max(1, scaleY / height);
  context.shadowColor = "#64e4ff";
  context.shadowBlur = 11;
  context.beginPath();
  context.moveTo(0, scanY);
  context.lineTo(scanX, scanY);
  context.stroke();
  if (!active) return;
  const lineCount = Math.min(56, active);
  const motionSpan = SCAN_MOVE_WINDOW;
  context.lineCap = "round";
  for (let line = 0; line < lineCount; line++) {
    const pair = first + Math.floor((line + 0.5) * active / lineCount);
    const a = pairs[pair * 2];
    const b = pairs[pair * 2 + 1];
    const start = pairStages[pair];
    const t = Math.max(0, Math.min(1, (progressValue - start) / motionSpan));
    const eased = t * t * t * (10 + t * (-15 + 6 * t));
    const ax = (a % width + 0.5) / width;
    const ay = (Math.floor(a / width) + 0.5) / height;
    const bx = targets[a * 2];
    const by = targets[a * 2 + 1];
    const cx = (b % width + 0.5) / width;
    const cy = (Math.floor(b / width) + 0.5) / height;
    const dx = targets[b * 2];
    const dy = targets[b * 2 + 1];
    const x1 = (ax + (bx - ax) * eased) * scaleX;
    const y1 = (ay + (by - ay) * eased) * scaleY;
    const otherT = Math.max(0, Math.min(1, (progressValue - stages[b]) / motionSpan));
    const otherEase = otherT ** 3 * (10 + otherT * (-15 + 6 * otherT));
    const x2 = (cx + (dx - cx) * otherEase) * scaleX;
    const y2 = (cy + (dy - cy) * otherEase) * scaleY;
    const separation = Math.hypot(x2 - x1, y2 - y1);
    if (separation < 2) continue;
    const bend = Math.min(52, separation * 0.29);
    const direction = pair % 2 ? -1 : 1;
    const controlX = (x1 + x2) * 0.5 - (y2 - y1) / separation * bend * direction;
    const controlY = (y1 + y2) * 0.5 + (x2 - x1) / separation * bend * direction;
    const alpha = Math.sin(Math.PI * t) * Math.min(1, (1 - progressValue) * 9);
    context.strokeStyle = `rgba(103, 228, 255, ${0.83 * alpha})`;
    context.lineWidth = 1.3 + alpha;
    context.shadowColor = "#57dfff";
    context.shadowBlur = 10 * alpha;
    context.beginPath();
    context.moveTo(x1, y1);
    context.quadraticCurveTo(controlX, controlY, x2, y2);
    context.stroke();
    context.fillStyle = `rgba(219, 253, 255, ${alpha})`;
    context.beginPath();
    context.arc(x1, y1, 1.2 + alpha, 0, Math.PI * 2);
    context.arc(x2, y2, 1.2 + alpha, 0, Math.PI * 2);
    context.fill();
  }
}

function requestPaint() {
  if (!frame && renderer && width) frame = requestAnimationFrame(paint);
}

function updateFps(now, active) {
  if (!active) {
    fpsFrames = 0;
    fpsWindow = 0;
    metrics.fps.textContent = "—";
    return;
  }
  if (!fpsWindow) fpsWindow = now;
  fpsFrames++;
  if (now - fpsWindow >= 500) {
    metrics.fps.textContent = String(Math.round((fpsFrames - 1) * 1000 / (now - fpsWindow)));
    fpsFrames = 1;
    fpsWindow = now;
  }
}

function paint(now) {
  frame = undefined;
  if (!width) return;
  if (recording) {
    const job = recording;
    const elapsed = job.started === undefined ? 0 : now - job.started;
    setProgress((elapsed - 800) / job.duration);
    draw(job.background);
    videoContext.clearRect(0, 0, width, height);
    videoContext.drawImage(canvas, 0, 0, width, height);
    if (scanMode.checked) videoContext.drawImage(scanFx, 0, 0, width, height);
    updateFps(now, true);
    if (elapsed >= job.duration + 2300 && job.recorder.state === "recording") {
      job.completed = true;
      job.recorder.stop();
    } else if (job.recorder.state !== "inactive" || job.started === undefined) {
      requestPaint();
    }
    return;
  }
  if (playing) {
    if (playTime !== undefined) setProgress(progress + (now - playTime) / animationDuration());
    playTime = now;
    if (progress >= 1) setPlaying(false);
  }
  draw();
  updateFps(now, playing);
  if (playing) requestPaint();
}

function updateOverlay() {
  const opacity = Number(inputs.overlay.value) / 100;
  overlay.style.opacity = opacity;
  byId("overlay-value").textContent = `${Math.round(opacity * 100)}%`;
}

function fail(message) {
  worker?.terminate();
  worker = null;
  width = height = 0;
  ready = false;
  positions = undefined;
  blockPlayback = undefined;
  blockPending = false;
  scanPlayback = undefined;
  scanPending = false;
  pngRequests.clear();
  picture.hidden = true;
  blockGuide.hidden = blockProgress.hidden = true;
  stageMessage.textContent = message;
  stageMessage.hidden = false;
  setStatus("加载失败", "error");
  setPlaying(false);
  if (recording) cancelRecording("录制已中断");
  for (const element of Object.values(metrics)) element.textContent = "—";
  syncControls();
}

function startJob(at = 0) {
  if (!source || recording) return;
  emptyState.hidden = true;
  delete byId("workspace").dataset.empty;
  clearTimeout(alphaTimer);
  try {
    renderer ??= new PixelRenderer(canvas);
  } catch (error) {
    fail(error.message);
    return;
  }
  worker?.terminate();
  pngRequests.clear();
  width = height = 0;
  positions = undefined;
  blockPlayback = undefined;
  blockPending = false;
  scanPlayback = undefined;
  scanPending = false;
  flowSimilarity = undefined;
  delete blockGuide.dataset.step;
  blockGuide.hidden = blockProgress.hidden = true;
  ready = false;
  paused = false;
  optimized = false;
  desiredProgress = at;
  setPlaying(false);
  setProgress(0);
  picture.hidden = true;
  stageMessage.textContent = "正在预处理图片…";
  stageMessage.hidden = false;
  setStatus("读取图像", "active");
  for (const element of Object.values(metrics)) element.textContent = "—";
  syncControls();

  try {
    worker = new Worker("./worker.js");
  } catch (error) {
    fail(error.message);
    return;
  }
  const current = worker;
  current.onmessage = ({ data }) => {
    if (worker !== current) return;
    try {
      receive(data);
    } catch (error) {
      fail(error.message);
    }
  };
  current.onerror = event => {
    if (worker === current) fail(event.message || "计算线程无法启动，请通过静态服务器打开页面。");
  };
  current.postMessage({
    type: "start",
    ...source,
    maxSide: Number(resolutions.find(input => input.checked).value),
    weight: Number(inputs.alpha.value),
    preview: inputs["optimization-mode"].value,
    targetFile: targetOverride,
  });
}

function receive(data) {
  if (data.type === "error") {
    fail(data.message);
    return;
  }
  if (data.type === "png") {
    const name = pngRequests.get(data.id);
    pngRequests.delete(data.id);
    if (data.blob && name) download(data.blob, name);
    if (data.message) showNotice(`PNG 导出失败 · ${data.message}`);
    return;
  }
  if (data.type === "block-plan") {
    blockPending = false;
    blockPlayback = {
      positions: data.positions,
      timeline: new BlockTimeline(width, height, data.swaps, data.offsets),
      blockOrder: data.blockOrder,
    };
    showSimilarity();
    if (blockMode.checked) {
      setPlaying(false);
      requestPaint();
      syncControls();
    }
    return;
  }
  if (data.type === "scan-plan") {
    scanPending = false;
    scanPlayback = {
      positions: data.positions,
      stages: data.stages,
      pairs: data.pairs,
      pairStages: data.pairStages,
    };
    renderer.setScanPlan(data.positions, data.stages, data.pairs, SCAN_MOVE_WINDOW);
    showSimilarity();
    if (scanMode.checked) {
      setPlaying(false);
      requestPaint();
      syncControls();
    }
    return;
  }
  if (data.type === "image") {
    ({ width, height } = data);
    renderer.setImage(data);
    overlay.width = width;
    overlay.height = height;
    overlay.getContext("2d").putImageData(new ImageData(data.colors, width, height), 0, 0);
    scanFx.width = width;
    scanFx.height = height;
    metrics.size.textContent = `${width} × ${height}`;
    metrics.pixels.textContent = integer.format(width * height);
    picture.hidden = false;
    stageMessage.hidden = true;
    fitPicture();
    setStatus("正在分析图像", "active");
    syncControls();
    return;
  }

  if (data.positions) {
    const recycled = recording ? data.positions : positions;
    if (!recording) {
      renderer.setTargets(data.positions);
      positions = data.positions;
      if (!ready) {
        ready = true;
        setProgress(desiredProgress);
        setPlaying(false);
      }
      if (progress > 0) requestPaint();
    }
    worker.postMessage({ type: "ack", recycled }, recycled ? [recycled.buffer] : []);
  }
  optimized = data.done;
  if (recording) return;
  metrics.swaps.textContent = integer.format(data.swaps);
  flowSimilarity = data.similarity;
  showSimilarity();
  if (!playing && progress === 0) {
    if (optimized && (!blockMode.checked || blockPlayback) && (!scanMode.checked || scanPlayback)) setStatus("可以开始精化", "ready");
    else if (paused) setStatus("图像分析已暂停");
    else setStatus(`图像分析 ${Math.round(data.fraction * 100)}%`, "active");
  }
  prepareBlocks();
  prepareScan();
  syncControls();
}

function loadSource(file, preset) {
  if (recording) return;
  dropRequest?.abort();
  dropRequest = undefined;
  if (file?.type && file.type !== "application/octet-stream" && !file.type.startsWith("image/")) {
    showNotice("请选择图片文件。");
    return;
  }
  source = file ? { file } : { preset };
  byId("source-name").textContent = file ? file.name : presetNames[preset];
  for (const button of presets) button.setAttribute("aria-pressed", String(button.dataset.preset === preset));
  startJob();
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function savePng(final) {
  const name = final ? "fake-ai-image-plus-result.png" : "fake-ai-image-plus-frame.png";
  if (final || progress === 0 || progress === 1) {
    const snapshot = final || progress === 1 ? positions?.slice() : undefined;
    const id = ++pngSequence;
    pngRequests.set(id, name);
    worker.postMessage({ type: "png", id, positions: snapshot }, snapshot ? [snapshot.buffer] : []);
    return;
  }
  try {
    renderer.setScale(1);
    draw();
    videoCanvas.width = width;
    videoCanvas.height = height;
    videoContext.clearRect(0, 0, width, height);
    videoContext.drawImage(canvas, 0, 0, width, height);
    if (scanMode.checked) videoContext.drawImage(scanFx, 0, 0, width, height);
    videoCanvas.toBlob(blob => {
      if (blob) download(blob, name);
      else showNotice("PNG 导出失败。");
    }, "image/png");
  } catch (error) {
    showNotice(`PNG 导出失败 · ${error.message}`);
  } finally {
    fitPicture();
  }
}

function listVideoFormats() {
  if (typeof MediaRecorder === "undefined" || !canvas.captureStream || !MediaRecorder.isTypeSupported) return [];
  return [
    { name: "WebM", candidates: ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm"], extension: "webm" },
    { name: "MP4", candidates: ["video/mp4;codecs=avc1.42001f", "video/mp4"], extension: "mp4" },
  ].flatMap(format => {
    const mime = format.candidates.find(type => MediaRecorder.isTypeSupported(type));
    return mime ? [{ ...format, mime }] : [];
  });
}

function backgroundRgb() {
  const value = Number.parseInt(inputs.background.value.slice(1), 16);
  return [value >> 16, (value >> 8) & 255, value & 255].map(channel => channel / 255);
}

function finishRecording(job) {
  job.stream.getTracks().forEach(track => track.stop());
  if (recording !== job) return;
  recording = null;
  if (job.completed && job.chunks.length && !job.error) {
    const type = job.recorder.mimeType || job.format.mime;
    const blob = new Blob(job.chunks, { type });
    download(blob, `fake-ai-image-plus-${width}x${height}.${job.format.extension}`);
    showNotice("动画已导出。");
  } else if (job.error) {
    showNotice(job.error);
  } else {
    showNotice("未生成视频，请尝试另一种格式。");
  }
  if (worker) {
    worker.postMessage({ type: "pause", value: paused });
    worker.postMessage({ type: "refresh" });
  }
  if (job.completed) setProgress(1);
  else setProgress(job.previousProgress);
  fitPicture();
  updateOverlay();
  syncControls();
  setPlaying(false);
}

function cancelRecording(reason) {
  const job = recording;
  if (!job) return;
  job.error = reason;
  job.completed = false;
  if (job.recorder.state !== "inactive") job.recorder.stop();
  else finishRecording(job);
}

function record(format) {
  if (!format || recording || !ready) return;
  if (document.hidden) {
    showNotice("切换到当前页面后再开始录制。");
    return;
  }
  const previousProgress = progress;
  setPlaying(false);
  setProgress(0);
  const background = backgroundRgb();
  let stream;
  try {
    renderer.setScale(1);
    draw(background);
    videoCanvas.width = width;
    videoCanvas.height = height;
    videoContext.fillStyle = inputs.background.value;
    videoContext.fillRect(0, 0, width, height);
    videoContext.drawImage(canvas, 0, 0, width, height);
    if (scanMode.checked) videoContext.drawImage(scanFx, 0, 0, width, height);
    stream = videoCanvas.captureStream(60);
    const recorder = new MediaRecorder(stream, {
      mimeType: format.mime,
      videoBitsPerSecond: Math.max(1_500_000, Math.min(18_000_000, width * height * 18)),
    });
    const job = { stream, recorder, format, chunks: [], previousProgress, background, duration: animationDuration() };
    recording = job;
    recorder.onstart = () => {
      job.started = performance.now();
      requestPaint();
    };
    recorder.ondataavailable = event => { if (event.data.size) job.chunks.push(event.data); };
    recorder.onstop = () => finishRecording(job);
    recorder.onerror = event => cancelRecording(`视频录制失败 · ${event.error?.message || "请尝试其他格式"}`);
    recorder.start();
    overlay.style.opacity = 0;
    worker.postMessage({ type: "pause", value: true });
    syncControls();
    setStatus("正在录制视频", "active");
    requestPaint();
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    recording = null;
    setProgress(previousProgress);
    fitPicture();
    syncControls();
    showNotice(`视频录制失败 · ${error.message}`);
  }
}

byId("close-video").onclick = () => videoDialog.close();
for (const format of compatibleFormats) videoFormat.add(new Option(format.name, format.extension));

const fileInput = byId("file");
byId("upload").onclick = () => fileInput.click();
byId("upload-mobile").onclick = () => fileInput.click();
byId("upload-initial").onclick = () => fileInput.click();
fileInput.onchange = () => {
  if (fileInput.files[0]) loadSource(fileInput.files[0]);
  fileInput.value = "";
};
const targetInput = byId("target-file");
byId("target-upload").onclick = () => targetInput.click();
targetInput.onchange = () => {
  const [file] = targetInput.files;
  targetInput.value = "";
  if (!file) return;
  if (file.type && !file.type.startsWith("image/")) {
    showNotice("请选择图像文件作为基准图。");
    return;
  }
  targetOverride = file;
  byId("target-name").textContent = file.name;
  if (source && !recording) startJob(ready ? progress : desiredProgress);
};
byId("target-reset").onclick = () => {
  if (!targetOverride) return;
  targetOverride = null;
  byId("target-name").textContent = "内置 target.png";
  if (source && !recording) startJob(ready ? progress : desiredProgress);
};
for (const button of presets) button.onclick = () => loadSource(null, button.dataset.preset);
for (const input of resolutions) input.onchange = () => startJob(ready ? progress : desiredProgress);
for (const input of animationModes) input.onchange = () => {
  byId("duration-value").textContent = `${animationDuration() / 1000} 秒`;
  byId("picture").classList.toggle("scan-mode", scanMode.checked);
  showSimilarity();
  setProgress(0);
  setPlaying(false);
  prepareBlocks();
  prepareScan();
  syncControls();
  requestPaint();
};

function acceptsDrag(transfer) {
  const types = Array.from(transfer?.types ?? []);
  return types.includes("Files") || types.includes("text/uri-list") ||
    Array.from(transfer?.items ?? []).some(item => item.kind === "file");
}

function droppedImageUrl(transfer) {
  const uri = transfer.getData("text/uri-list").split(/\r?\n/).find(line => line && !line.startsWith("#"));
  const markup = document.createElement("template");
  markup.innerHTML = transfer.getData("text/html");
  const src = markup.content.querySelector("img")?.getAttribute("src");
  const candidate = src && /^[a-z][a-z0-9+.-]*:/i.test(src) ? src : uri || src;
  if (!candidate) return null;
  try {
    const url = new URL(candidate, location.href);
    if (url.protocol === "data:" && /^data:image\//i.test(url.href)) return url;
    if (!["http:", "https:", "blob:"].includes(url.protocol)) return null;
    if (src || /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg|heic|heif)$/i.test(url.pathname)) return url;
  } catch {
    return null;
  }
  return null;
}

async function loadDroppedUrl(url) {
  dropRequest?.abort();
  const request = new AbortController();
  dropRequest = request;
  try {
    const response = await fetch(url, { signal: request.signal, credentials: "omit" });
    if (!response.ok) throw new Error("image request failed");
    const blob = await response.blob();
    if (!blob.type.startsWith("image/")) throw new Error("invalid image type");
    const name = /^https?:$/.test(url.protocol) ? url.pathname.split("/").pop() : null;
    loadSource(new File([blob], name || "拖入的图片", { type: blob.type }));
  } catch {
    if (!request.signal.aborted) showNotice("无法读取该网页图片。请保存到本地后再拖入。");
  } finally {
    if (dropRequest === request) dropRequest = undefined;
  }
}

let dragDepth = 0;
function clearDrag() {
  dragDepth = 0;
  document.body.classList.remove("is-dragging");
}
function allowDrop(event) {
  if (!acceptsDrag(event.dataTransfer)) return false;
  event.preventDefault();
  event.dataTransfer.dropEffect = recording ? "none" : "copy";
  document.body.classList.toggle("is-dragging", !recording);
  return true;
}
document.addEventListener("dragenter", event => { if (allowDrop(event)) dragDepth++; });
document.addEventListener("dragover", allowDrop);
document.addEventListener("dragleave", () => { if (--dragDepth <= 0) clearDrag(); });
document.addEventListener("dragend", clearDrag);
document.addEventListener("drop", event => {
  const transfer = event.dataTransfer;
  clearDrag();
  if (!acceptsDrag(transfer)) return;
  event.preventDefault();
  if (recording) return;
  const files = Array.from(transfer.files);
  if (!files.length) {
    for (const item of Array.from(transfer.items ?? [])) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  const file = files.find(item => item.type.startsWith("image/")) ?? files[0];
  if (file) loadSource(file);
  else {
    const url = droppedImageUrl(transfer);
    if (url) loadDroppedUrl(url);
    else showNotice("请拖入图片文件。");
  }
});

actions.play.onclick = () => {
  if (!playing && progress === 1) setProgress(0);
  setPlaying(!playing);
  requestPaint();
};
actions.replay.onclick = () => { setProgress(0); setPlaying(true); };
inputs.progress.oninput = () => {
  setProgress(Number(inputs.progress.value) / 1000);
  setPlaying(false);
  requestPaint();
};
inputs.overlay.oninput = () => { sliderFill(inputs.overlay); updateOverlay(); };
inputs.alpha.oninput = () => {
  sliderFill(inputs.alpha);
  byId("alpha-value").textContent = Number(inputs.alpha.value).toFixed(2);
  clearTimeout(alphaTimer);
  alphaTimer = setTimeout(() => startJob(ready ? progress : desiredProgress), 180);
};
inputs.swirl.oninput = () => {
  sliderFill(inputs.swirl);
  byId("swirl-value").textContent = `${inputs.swirl.value}%`;
  requestPaint();
};
inputs.background.onchange = () => stage.style.setProperty("--stage-color", inputs.background.value);
inputs.particles.onchange = requestPaint;
inputs["optimization-mode"].onchange = () => {
  if (inputs["optimization-mode"].value === "silent" && !optimized) setPlaying(false);
  worker?.postMessage({ type: "mode", value: inputs["optimization-mode"].value });
  syncControls();
};
actions["pause-engine"].onclick = () => {
  paused = !paused;
  worker.postMessage({ type: "pause", value: paused });
  if (!playing) setStatus(paused ? "图像分析已暂停" : "正在分析图像", paused ? "" : "active");
  syncControls();
};
actions["reset-engine"].onclick = () => startJob(ready ? progress : desiredProgress);

actions["export-frame"].onclick = () => savePng(false);
actions["export-final"].onclick = () => savePng(true);
actions["export-video"].onclick = () => videoDialog.showModal();
byId("video-form").onsubmit = event => {
  event.preventDefault();
  videoDialog.close();
  record(compatibleFormats.find(format => format.extension === videoFormat.value));
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden && recording) cancelRecording("页面切到后台，录制已停止。");
  playTime = undefined;
});
canvas.addEventListener("webglcontextlost", event => {
  event.preventDefault();
  renderer = null;
  fail("WebGL 上下文已丢失，等待浏览器恢复。");
});
canvas.addEventListener("webglcontextrestored", () => startJob(desiredProgress));

new ResizeObserver(fitPicture).observe(stage);
for (const input of Object.values(inputs)) if (input.type === "range") sliderFill(input);
syncControls();
