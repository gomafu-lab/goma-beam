/**
 * Goma Beam — Application Controller (Top / Send / Receive)
 */
(function () {
  'use strict';

  const Protocol = window.GomaProtocol;
  const Vision = window.GomaVision;

  // =========================================================================
  // DOM References
  // =========================================================================
  const screens = {
    home: document.getElementById('screen-home'),
    send: document.getElementById('screen-send'),
    receive: document.getElementById('screen-receive'),
  };

  // Home
  const btnGoSend = document.getElementById('btn-go-send');
  const btnGoReceive = document.getElementById('btn-go-receive');

  // Send
  const btnSendBack = document.getElementById('btn-send-back');
  const wakeLockBadge = document.getElementById('wakelock-badge');
  const sendSetupPanel = document.getElementById('send-setup-panel');
  const sendActivePanel = document.getElementById('send-active-panel');
  const sendTextInput = document.getElementById('send-text-input');
  const sendMetaInfo = document.getElementById('send-meta-info');
  const sendIntervalRange = document.getElementById('send-interval-range');
  const sendIntervalLabel = document.getElementById('send-interval-label');
  const btnIntervalDec = document.getElementById('btn-interval-dec');
  const btnIntervalInc = document.getElementById('btn-interval-inc');
  const sendErrorMsg = document.getElementById('send-error-msg');
  const btnStartSend = document.getElementById('btn-start-send');
  const btnStopSend = document.getElementById('btn-stop-send');
  const sendGridCanvas = document.getElementById('send-grid-canvas');
  const sendFrameCounter = document.getElementById('send-frame-counter');
  const sendByteSummary = document.getElementById('send-byte-summary');
  const sendProgressFill = document.getElementById('send-progress-fill');
  const sendLiveIntervalRange = document.getElementById('send-live-interval-range');
  const sendLiveIntervalLabel = document.getElementById('send-live-interval-label');
  const btnLiveIntervalDec = document.getElementById('btn-live-interval-dec');
  const btnLiveIntervalInc = document.getElementById('btn-live-interval-inc');

  // Receive
  const btnReceiveBack = document.getElementById('btn-receive-back');
  const btnReceiveReset = document.getElementById('btn-receive-reset');
  const cameraSection = document.getElementById('camera-section');
  const cameraVideo = document.getElementById('camera-video');
  const cameraOverlay = document.getElementById('camera-overlay');
  const cameraGuideLabel = document.getElementById('camera-guide-label');
  const cameraErrorBox = document.getElementById('camera-error-box');
  const cameraErrorText = document.getElementById('camera-error-text');
  const btnRetryCamera = document.getElementById('btn-retry-camera');
  const receiveProgressPanel = document.getElementById('receive-progress-panel');
  const receiveStateBadge = document.getElementById('receive-state-badge');
  const receiveProgressText = document.getElementById('receive-progress-text');
  const receiveProgressFill = document.getElementById('receive-progress-fill');
  const receiveFrameMap = document.getElementById('receive-frame-map');
  const receiveDiagText = document.getElementById('receive-diag-text');
  const receiveResultPanel = document.getElementById('receive-result-panel');
  const receiveResultMeta = document.getElementById('receive-result-meta');
  const receivedTextOutput = document.getElementById('received-text-output');
  const btnCopyText = document.getElementById('btn-copy-text');
  const btnSaveFile = document.getElementById('btn-save-file');
  const btnReceiveAnother = document.getElementById('btn-receive-another');

  // =========================================================================
  // Shared State
  // =========================================================================
  let currentScreen = 'home';

  // Sender state
  const INTERVAL_MIN = 100;
  const INTERVAL_MAX = 1000;
  const INTERVAL_STEP = 50;
  let sendIntervalMs = 300;
  let isSending = false;
  let sendPayload = null;
  let sendFrameIdx = 0;
  let sendTimerId = null;
  let wakeLockSentinel = null;

  // Receiver state
  const ANALYSIS_MAX_DIM = 384; // Downsampled dimension for low mobile CPU usage
  const SCAN_MIN_INTERVAL_MS = 55; // ~18fps analysis ceiling
  const analysisCanvas = document.createElement('canvas');
  const analysisCtx = analysisCanvas.getContext('2d', { willReadFrequently: true });
  const overlayCtx = cameraOverlay.getContext('2d');

  let mediaStream = null;
  let scanRafId = null;
  let lastScanTime = 0;
  let activeSessionId = null;
  let activeTotalFrames = 0;
  let receivedFrames = new Map();
  let frameDotElements = [];
  let validReadCount = 0;
  let crcMissCount = 0;
  let isCompleted = false;
  let completedText = '';
  let lastLockTimestamp = 0;

  // =========================================================================
  // Screen Navigation
  // =========================================================================
  function showScreen(name) {
    if (currentScreen === 'send' && name !== 'send') {
      stopSending();
    }
    if (currentScreen === 'receive' && name !== 'receive') {
      stopReceiverCamera();
    }

    currentScreen = name;
    Object.keys(screens).forEach((key) => {
      const el = screens[key];
      const active = key === name;
      el.hidden = !active;
      el.classList.toggle('screen--active', active);
    });

    window.scrollTo(0, 0);

    if (name === 'send') {
      updateSendMeta();
    } else if (name === 'receive') {
      resetReceiveSession();
      startReceiverCamera();
    }
  }

  // =========================================================================
  // Wake Lock API (Sender Screen Sleep Prevention)
  // =========================================================================
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || !navigator.wakeLock) {
      wakeLockBadge.hidden = true;
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockBadge.hidden = false;
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
        if (!isSending) {
          wakeLockBadge.hidden = true;
        }
      });
    } catch (_err) {
      wakeLockBadge.hidden = true;
    }
  }

  async function releaseWakeLock() {
    wakeLockBadge.hidden = true;
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch (_err) {
        // Ignore release errors
      }
      wakeLockSentinel = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (currentScreen === 'send' && isSending && !wakeLockSentinel) {
        requestWakeLock();
      }
    } else {
      if (currentScreen === 'receive' && !isCompleted) {
        stopScanLoop();
      }
    }
    if (document.visibilityState === 'visible' && currentScreen === 'receive' && mediaStream && !isCompleted) {
      startScanLoop();
    }
  });

  // =========================================================================
  // Sender Controller
  // =========================================================================
  const textEncoder = new TextEncoder();

  function updateSendMeta() {
    const text = sendTextInput.value;
    if (!text.length) {
      sendMetaInfo.textContent = '0 バイト / 0 フレーム';
      return;
    }
    const byteLen = textEncoder.encode(text).length;
    const frames = Math.max(1, Math.ceil(byteLen / Protocol.MAX_PAYLOAD_BYTES));
    sendMetaInfo.textContent = `${byteLen.toLocaleString()} バイト / ${frames} フレーム`;
  }

  function setSendInterval(ms) {
    const clamped = Math.max(INTERVAL_MIN, Math.min(INTERVAL_MAX, Math.round(ms / INTERVAL_STEP) * INTERVAL_STEP));
    sendIntervalMs = clamped;
    sendIntervalRange.value = String(clamped);
    sendIntervalLabel.textContent = `${clamped} ms`;
    sendLiveIntervalRange.value = String(clamped);
    sendLiveIntervalLabel.textContent = `${clamped}ms`;
  }

  function showSendError(message) {
    sendErrorMsg.textContent = message;
    sendErrorMsg.hidden = !message;
  }

  function renderCurrentSendFrame() {
    if (!isSending || !sendPayload) return;
    const frame = sendPayload.frames[sendFrameIdx];
    Protocol.renderFrameToCanvas(sendGridCanvas, frame);

    const displayIndex = sendFrameIdx + 1;
    const total = sendPayload.totalFrames;
    sendFrameCounter.textContent = `${displayIndex} / ${total}`;
    sendProgressFill.style.width = `${(displayIndex / total) * 100}%`;
  }

  function scheduleNextSendTick() {
    if (!isSending || !sendPayload) return;
    sendTimerId = window.setTimeout(() => {
      if (!isSending || !sendPayload) return;
      sendFrameIdx = (sendFrameIdx + 1) % sendPayload.totalFrames;
      renderCurrentSendFrame();
      scheduleNextSendTick();
    }, sendIntervalMs);
  }

  function startSending() {
    const text = sendTextInput.value;
    if (text.length === 0) {
      showSendError('送信するテキストを入力してください。');
      sendTextInput.focus();
      return;
    }

    showSendError('');
    try {
      sendPayload = Protocol.encodeTextToFrames(text);
    } catch (err) {
      showSendError(err.message || 'データのエンコードに失敗しました。');
      return;
    }

    isSending = true;
    sendFrameIdx = 0;
    sendSetupPanel.hidden = true;
    sendActivePanel.hidden = false;

    sendByteSummary.textContent = `${sendPayload.totalBytes.toLocaleString()} B（${sendPayload.totalFrames}枚）`;
    renderCurrentSendFrame();
    if (sendPayload.totalFrames > 1) {
      scheduleNextSendTick();
    }
    requestWakeLock();
  }

  function stopSending() {
    isSending = false;
    if (sendTimerId !== null) {
      window.clearTimeout(sendTimerId);
      sendTimerId = null;
    }
    sendPayload = null;
    sendActivePanel.hidden = true;
    sendSetupPanel.hidden = false;
    releaseWakeLock();
  }

  // =========================================================================
  // Receiver Controller
  // =========================================================================
  function setReceiveBadge(state, label) {
    receiveStateBadge.className = `state-badge state-badge--${state}`;
    receiveStateBadge.textContent = label;
  }

  function rebuildFrameMap(totalFrames) {
    receiveFrameMap.innerHTML = '';
    frameDotElements = [];
    if (totalFrames <= 0 || totalFrames > 240) {
      return;
    }
    const frag = document.createDocumentFragment();
    for (let i = 0; i < totalFrames; i++) {
      const dot = document.createElement('span');
      dot.className = 'frame-dot';
      dot.title = `フレーム ${i + 1}`;
      frameDotElements.push(dot);
      frag.appendChild(dot);
    }
    receiveFrameMap.appendChild(frag);
  }

  function updateReceiveProgressUI(justReceivedIdx) {
    if (activeTotalFrames <= 0) {
      receiveProgressText.textContent = '0 / -- フレーム';
      receiveProgressFill.style.width = '0%';
      return;
    }

    const got = receivedFrames.size;
    const pct = Math.round((got / activeTotalFrames) * 100);
    receiveProgressText.textContent = `${got} / ${activeTotalFrames} フレーム (${pct}%)`;
    receiveProgressFill.style.width = `${pct}%`;

    if (frameDotElements.length === activeTotalFrames) {
      for (let i = 0; i < frameDotElements.length; i++) {
        const el = frameDotElements[i];
        if (i === justReceivedIdx) {
          el.className = 'frame-dot frame-dot--recent';
        } else if (receivedFrames.has(i)) {
          el.className = 'frame-dot frame-dot--ok';
        } else {
          el.className = 'frame-dot';
        }
      }
    }
  }

  function resetReceiveSession() {
    activeSessionId = null;
    activeTotalFrames = 0;
    receivedFrames.clear();
    frameDotElements = [];
    validReadCount = 0;
    crcMissCount = 0;
    isCompleted = false;
    completedText = '';
    lastLockTimestamp = 0;

    receiveFrameMap.innerHTML = '';
    receiveProgressPanel.hidden = false;
    receiveResultPanel.hidden = true;
    cameraSection.hidden = false;
    setReceiveBadge('idle', '探索中');
    receiveProgressText.textContent = '0 / -- フレーム';
    receiveProgressFill.style.width = '0%';
    receiveDiagText.textContent = '背面カメラでカラーグリッドをスキャン中...';
    cameraGuideLabel.textContent = 'グリッド全体が映るように合わせてください';
    btnCopyText.textContent = 'テキストをコピー';
  }

  async function startReceiverCamera() {
    cameraErrorBox.hidden = true;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const hint = window.isSecureContext
        ? 'このブラウザではカメラAPI（getUserMedia）が利用できません。Android Chromeでお試しください。'
        : 'カメラを使用するには HTTPS 接続が必要です（GitHub Pages または localhost から開いてください）。';
      showCameraError(hint);
      return;
    }

    stopReceiverCamera();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      // User may have navigated away while waiting for permission
      if (currentScreen !== 'receive') {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      mediaStream = stream;
      cameraVideo.srcObject = stream;
      await cameraVideo.play();
      startScanLoop();
    } catch (err) {
      let msg = 'カメラを起動できませんでした。カメラの権限を許可して再試行してください。';
      if (err && err.name === 'NotAllowedError') {
        msg = 'カメラへのアクセスが拒否されました。ブラウザの設定からカメラ権限を許可してください。';
      } else if (err && err.name === 'NotFoundError') {
        msg = '背面カメラが見つかりませんでした。カメラ付きの端末でお試しください。';
      }
      showCameraError(msg);
    }
  }

  function showCameraError(msg) {
    cameraErrorText.textContent = msg;
    cameraErrorBox.hidden = false;
    setReceiveBadge('idle', 'カメラ未接続');
    receiveDiagText.textContent = 'カメラの起動待ち';
  }

  function stopScanLoop() {
    if (scanRafId !== null) {
      window.cancelAnimationFrame(scanRafId);
      scanRafId = null;
    }
  }

  function stopReceiverCamera() {
    stopScanLoop();
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    cameraVideo.srcObject = null;
    clearOverlay();
  }

  function clearOverlay() {
    overlayCtx.clearRect(0, 0, cameraOverlay.width, cameraOverlay.height);
  }

  function drawOverlay(analysisW, analysisH, result) {
    const cssW = cameraOverlay.clientWidth;
    const cssH = cameraOverlay.clientHeight;
    if (cssW === 0 || cssH === 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (cameraOverlay.width !== targetW || cameraOverlay.height !== targetH) {
      cameraOverlay.width = targetW;
      cameraOverlay.height = targetH;
    }

    overlayCtx.save();
    overlayCtx.scale(dpr, dpr);
    overlayCtx.clearRect(0, 0, cssW, cssH);

    if (result && result.detected && result.boardCorners && result.corners) {
      // Exact object-fit: cover mapping from analysis canvas -> overlay CSS coords
      const vw = cameraVideo.videoWidth || analysisW;
      const vh = cameraVideo.videoHeight || analysisH;
      const coverScale = Math.max(cssW / vw, cssH / vh);
      const offsetX = (cssW - vw * coverScale) * 0.5;
      const offsetY = (cssH - vh * coverScale) * 0.5;
      const sx = (vw / analysisW) * coverScale;
      const sy = (vh / analysisH) * coverScale;

      const mapPt = (pt) => ({
        x: pt.x * sx + offsetX,
        y: pt.y * sy + offsetY,
      });

      const boardPts = result.boardCorners.map(mapPt);
      const finderPts = result.corners.map(mapPt);
      const strokeColor = result.frame ? '#10b981' : '#f59e0b';

      // Draw outer 16x16 grid outline
      overlayCtx.beginPath();
      overlayCtx.moveTo(boardPts[0].x, boardPts[0].y);
      for (let i = 1; i < 4; i++) {
        overlayCtx.lineTo(boardPts[i].x, boardPts[i].y);
      }
      overlayCtx.closePath();
      overlayCtx.lineWidth = 3;
      overlayCtx.strokeStyle = strokeColor;
      overlayCtx.stroke();

      // Draw 4 corner finder center markers
      for (let i = 0; i < 4; i++) {
        overlayCtx.beginPath();
        overlayCtx.arc(finderPts[i].x, finderPts[i].y, 6, 0, Math.PI * 2);
        overlayCtx.fillStyle = strokeColor;
        overlayCtx.fill();
        overlayCtx.lineWidth = 2;
        overlayCtx.strokeStyle = '#ffffff';
        overlayCtx.stroke();
      }
    } else {
      // Subtle alignment bracket guide when searching
      const side = Math.min(cssW, cssH) * 0.68;
      const x0 = (cssW - side) * 0.5;
      const y0 = (cssH - side) * 0.5;
      const leg = Math.max(18, side * 0.13);

      overlayCtx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      overlayCtx.lineWidth = 3;
      overlayCtx.lineCap = 'round';
      overlayCtx.beginPath();
      // TL
      overlayCtx.moveTo(x0, y0 + leg);
      overlayCtx.lineTo(x0, y0);
      overlayCtx.lineTo(x0 + leg, y0);
      // TR
      overlayCtx.moveTo(x0 + side - leg, y0);
      overlayCtx.lineTo(x0 + side, y0);
      overlayCtx.lineTo(x0 + side, y0 + leg);
      // BR
      overlayCtx.moveTo(x0 + side, y0 + side - leg);
      overlayCtx.lineTo(x0 + side, y0 + side);
      overlayCtx.lineTo(x0 + side - leg, y0 + side);
      // BL
      overlayCtx.moveTo(x0 + leg, y0 + side);
      overlayCtx.lineTo(x0, y0 + side);
      overlayCtx.lineTo(x0, y0 + side - leg);
      overlayCtx.stroke();
    }

    overlayCtx.restore();
  }

  function handleDecodedFrame(frame) {
    validReadCount++;

    // Detect brand new transfer session
    if (
      activeSessionId === null ||
      frame.sessionId !== activeSessionId ||
      frame.totalFrames !== activeTotalFrames
    ) {
      activeSessionId = frame.sessionId;
      activeTotalFrames = frame.totalFrames;
      receivedFrames.clear();
      rebuildFrameMap(activeTotalFrames);
    }

    const isNew = !receivedFrames.has(frame.frameIndex);
    if (isNew) {
      receivedFrames.set(frame.frameIndex, frame.payload);
    }

    setReceiveBadge('receiving', '受信中');
    updateReceiveProgressUI(frame.frameIndex);

    // Check completion
    if (receivedFrames.size === activeTotalFrames) {
      const assembled = Protocol.assembleFramesToText(receivedFrames, activeTotalFrames);
      if (assembled) {
        completeReception(assembled.text, assembled.totalBytes, activeTotalFrames);
      }
    }
  }

  function completeReception(text, totalBytes, totalFrames) {
    isCompleted = true;
    completedText = text;

    // Stop camera to conserve battery while user copies or saves result
    stopReceiverCamera();

    setReceiveBadge('done', '受信完了');
    cameraSection.hidden = true;
    receiveProgressPanel.hidden = true;
    receiveResultPanel.hidden = false;

    receivedTextOutput.value = text;
    receiveResultMeta.textContent = `全 ${totalFrames} フレーム / ${totalBytes.toLocaleString()} バイト`;

    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate(35);
    }
  }

  function startScanLoop() {
    stopScanLoop();
    lastScanTime = 0;

    function tick(now) {
      if (currentScreen !== 'receive' || !mediaStream || isCompleted) {
        scanRafId = null;
        return;
      }

      if (
        now - lastScanTime >= SCAN_MIN_INTERVAL_MS &&
        cameraVideo.readyState >= 2 &&
        cameraVideo.videoWidth > 0 &&
        cameraVideo.videoHeight > 0
      ) {
        lastScanTime = now;
        processVideoFrame(now);
      }

      scanRafId = window.requestAnimationFrame(tick);
    }

    scanRafId = window.requestAnimationFrame(tick);
  }

  function processVideoFrame(now) {
    const vw = cameraVideo.videoWidth;
    const vh = cameraVideo.videoHeight;
    const scale = Math.min(1, ANALYSIS_MAX_DIM / Math.max(vw, vh));
    const aw = Math.max(160, Math.round(vw * scale));
    const ah = Math.max(120, Math.round(vh * scale));

    if (analysisCanvas.width !== aw || analysisCanvas.height !== ah) {
      analysisCanvas.width = aw;
      analysisCanvas.height = ah;
    }

    analysisCtx.drawImage(cameraVideo, 0, 0, aw, ah);
    const imgData = analysisCtx.getImageData(0, 0, aw, ah);
    const result = Vision.analyzeImageRGBA(imgData.data, aw, ah);

    drawOverlay(aw, ah, result);

    if (result.detected) {
      lastLockTimestamp = now;
      if (result.frame) {
        cameraGuideLabel.textContent = `フレーム ${result.frame.frameIndex + 1} / ${result.frame.totalFrames} 読取OK`;
        handleDecodedFrame(result.frame);
      } else {
        crcMissCount++;
        if (activeTotalFrames === 0) {
          setReceiveBadge('locked', '位置検出中');
        }
        cameraGuideLabel.textContent = 'グリッド検出・色解析中（ブレずに保持）';
      }
    } else if (now - lastLockTimestamp > 600) {
      if (activeTotalFrames === 0) {
        setReceiveBadge('idle', '探索中');
      }
      cameraGuideLabel.textContent = 'グリッド全体が映るように合わせてください';
    }

    if (!isCompleted) {
      receiveDiagText.textContent =
        `CRC一致: ${validReadCount}回 / 再試行: ${crcMissCount}回（解析解像度 ${aw}×${ah}）`;
    }
  }

  // =========================================================================
  // Clipboard Copy & File Save
  // =========================================================================
  async function copyReceivedText() {
    if (!completedText && !receivedTextOutput.value) return;
    const text = completedText || receivedTextOutput.value;

    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (_err) {
        copied = false;
      }
    }

    if (!copied) {
      receivedTextOutput.focus();
      receivedTextOutput.select();
      try {
        copied = document.execCommand('copy');
      } catch (_err) {
        copied = false;
      }
    }

    if (copied) {
      btnCopyText.textContent = 'コピーしました！';
      window.setTimeout(() => {
        btnCopyText.textContent = 'テキストをコピー';
      }, 1800);
    } else {
      btnCopyText.textContent = '手動で選択してコピーしてください';
    }
  }

  function saveReceivedTextFile() {
    const text = completedText || receivedTextOutput.value;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `goma-beam-${stamp}.txt`;

    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================
  btnGoSend.addEventListener('click', () => showScreen('send'));
  btnGoReceive.addEventListener('click', () => showScreen('receive'));

  btnSendBack.addEventListener('click', () => showScreen('home'));
  btnReceiveBack.addEventListener('click', () => showScreen('home'));

  sendTextInput.addEventListener('input', () => {
    updateSendMeta();
    if (sendErrorMsg.hidden === false) showSendError('');
  });

  sendIntervalRange.addEventListener('input', (e) => setSendInterval(Number(e.target.value)));
  sendLiveIntervalRange.addEventListener('input', (e) => setSendInterval(Number(e.target.value)));

  btnIntervalDec.addEventListener('click', () => setSendInterval(sendIntervalMs - INTERVAL_STEP));
  btnIntervalInc.addEventListener('click', () => setSendInterval(sendIntervalMs + INTERVAL_STEP));
  btnLiveIntervalDec.addEventListener('click', () => setSendInterval(sendIntervalMs - INTERVAL_STEP));
  btnLiveIntervalInc.addEventListener('click', () => setSendInterval(sendIntervalMs + INTERVAL_STEP));

  btnStartSend.addEventListener('click', startSending);
  btnStopSend.addEventListener('click', stopSending);

  btnRetryCamera.addEventListener('click', startReceiverCamera);
  btnReceiveReset.addEventListener('click', () => {
    const needRestart = !mediaStream;
    resetReceiveSession();
    if (needRestart) startReceiverCamera();
  });

  btnCopyText.addEventListener('click', copyReceivedText);
  btnSaveFile.addEventListener('click', saveReceivedTextFile);
  btnReceiveAnother.addEventListener('click', () => {
    resetReceiveSession();
    startReceiverCamera();
  });

  // Initialize default values
  setSendInterval(300);
  updateSendMeta();
})();
