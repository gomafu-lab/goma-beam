/**
 * Goma Beam — Application Controller (Top / Send [Text & Image] / Receive)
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
  const tabSendText = document.getElementById('tab-send-text');
  const tabSendImage = document.getElementById('tab-send-image');
  const sendModeText = document.getElementById('send-mode-text');
  const sendModeImage = document.getElementById('send-mode-image');
  const sendTextInput = document.getElementById('send-text-input');
  const sendMetaInfo = document.getElementById('send-meta-info');
  const sendImageInput = document.getElementById('send-image-input');
  const sendImageChangeInput = document.getElementById('send-image-change-input');
  const sendImagePicker = document.getElementById('send-image-picker');
  const sendImagePreviewCard = document.getElementById('send-image-preview-card');
  const sendImagePreview = document.getElementById('send-image-preview');
  const sendImageMeta = document.getElementById('send-image-meta');
  const sendImageNote = document.getElementById('send-image-note');
  const sendImageGrayscale = document.getElementById('send-image-grayscale');
  const presetButtons = Array.from(document.querySelectorAll('.preset-btn'));
  const sendIntervalRange = document.getElementById('send-interval-range');
  const sendIntervalLabel = document.getElementById('send-interval-label');
  const btnIntervalDec = document.getElementById('btn-interval-dec');
  const btnIntervalInc = document.getElementById('btn-interval-inc');
  const sendErrorMsg = document.getElementById('send-error-msg');
  const btnStartSend = document.getElementById('btn-start-send');
  const btnStopSend = document.getElementById('btn-stop-send');
  const sendGridCanvas = document.getElementById('send-grid-canvas');
  const sendFrameCounter = document.getElementById('send-frame-counter');
  const sendTypeLabel = document.getElementById('send-type-label');
  const sendByteSummary = document.getElementById('send-byte-summary');
  const sendProgressFill = document.getElementById('send-progress-fill');
  const sendSeekRow = document.getElementById('send-seek-row');
  const sendSeekRange = document.getElementById('send-seek-range');
  const btnSeekPrev = document.getElementById('btn-seek-prev');
  const btnSeekNext = document.getElementById('btn-seek-next');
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
  const receiveMissingRow = document.getElementById('receive-missing-row');
  const receiveDiagText = document.getElementById('receive-diag-text');
  const receiveResultPanel = document.getElementById('receive-result-panel');
  const receiveResultBadge = document.getElementById('receive-result-badge');
  const receiveResultMeta = document.getElementById('receive-result-meta');
  const receiveResultTextBox = document.getElementById('receive-result-text-box');
  const receivedTextOutput = document.getElementById('received-text-output');
  const btnCopyText = document.getElementById('btn-copy-text');
  const btnSaveFile = document.getElementById('btn-save-file');
  const receiveResultImageBox = document.getElementById('receive-result-image-box');
  const receivedImagePreview = document.getElementById('received-image-preview');
  const receiveImageActions = document.getElementById('receive-image-actions');
  const btnSaveImage = document.getElementById('btn-save-image');
  const btnShareImage = document.getElementById('btn-share-image');
  const btnReceiveAnother = document.getElementById('btn-receive-another');

  // =========================================================================
  // Shared State & Presets
  // =========================================================================
  let currentScreen = 'home';

  const IMAGE_PRESETS = {
    fast: { maxDim: 160, quality: 0.45 },
    standard: { maxDim: 240, quality: 0.55 },
    high: { maxDim: 720, quality: 0.82 },
    original: { original: true, quality: 0.92 },
  };

  // Sender state
  const INTERVAL_MIN = 100;
  const INTERVAL_MAX = 1000;
  const INTERVAL_STEP = 50;
  let sendMode = 'text'; // 'text' | 'image'
  let sendIntervalMs = 300;
  let isSending = false;
  let sendPayload = null;
  let sendFrameIdx = 0;
  let sendTimerId = null;
  let wakeLockSentinel = null;

  // Sender image state
  let selectedImageFile = null;
  let selectedPreset = 'standard';
  let preparedImage = null; // { bytes, mimeType, label, width, height, totalFrames, note }
  let sendPreviewObjectUrl = null;
  let compressJobId = 0;

  // Receiver state
  const ANALYSIS_MAX_DIM = 384; // Downsampled dimension for low mobile CPU usage
  const SCAN_MIN_INTERVAL_MS = 55; // ~18fps analysis ceiling
  const BUCKET_MAP_THRESHOLD = 800;
  const BUCKET_MAP_COUNT = 200;
  const analysisCanvas = document.createElement('canvas');
  const analysisCtx = analysisCanvas.getContext('2d', { willReadFrequently: true });
  const overlayCtx = cameraOverlay.getContext('2d');

  let mediaStream = null;
  let scanRafId = null;
  let lastScanTime = 0;
  let activeSessionId = null;
  let activePayloadType = null; // 'text' | 'image'
  let activeTotalFrames = 0;
  let receivedFrames = new Map();
  let frameDotElements = [];
  let frameMapBucketMode = false;
  let bucketReceivedCounts = null;
  let bucketTotals = null;
  let lastHighlightedDotIdx = -1;
  let validReadCount = 0;
  let crcMissCount = 0;
  let isCompleted = false;
  let completedText = '';
  let completedImage = null; // { blob, mimeType, ext, label, totalBytes }
  let receivedImageObjectUrl = null;
  let lastLockTimestamp = 0;

  // =========================================================================
  // Helpers
  // =========================================================================
  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    if (bytes >= 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${bytes} B`;
  }

  function formatDuration(totalFrames, intervalMs) {
    const sec = Math.max(1, Math.round((totalFrames * intervalMs) / 1000));
    if (sec < 60) return `約${sec}秒`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (min < 60) {
      return remSec > 0 ? `約${min}分${remSec}秒` : `約${min}分`;
    }
    const hr = Math.floor(min / 60);
    const remMin = min % 60;
    return remMin > 0 ? `約${hr}時間${remMin}分` : `約${hr}時間`;
  }

  function makeTimestampName(ext) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `goma-beam-${stamp}.${ext}`;
  }

  function revokeReceivedImageUrl() {
    if (receivedImageObjectUrl) {
      URL.revokeObjectURL(receivedImageObjectUrl);
      receivedImageObjectUrl = null;
    }
    receivedImagePreview.removeAttribute('src');
  }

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
      updatePreparedImageMeta();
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
  // Sender Controller (Text & Image)
  // =========================================================================
  const textEncoder = new TextEncoder();

  function setSendMode(mode) {
    sendMode = mode === 'image' ? 'image' : 'text';
    const isImage = sendMode === 'image';

    tabSendText.classList.toggle('seg-tab--active', !isImage);
    tabSendText.setAttribute('aria-selected', String(!isImage));
    tabSendImage.classList.toggle('seg-tab--active', isImage);
    tabSendImage.setAttribute('aria-selected', String(isImage));

    sendModeText.hidden = isImage;
    sendModeImage.hidden = !isImage;
    showSendError('');
  }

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

  function updatePreparedImageMeta() {
    if (!preparedImage) return;
    const dur = formatDuration(preparedImage.totalFrames, sendIntervalMs);
    sendImageMeta.textContent =
      `${preparedImage.width}×${preparedImage.height} ${preparedImage.label} / ` +
      `${formatBytes(preparedImage.bytes.length)} / ${preparedImage.totalFrames.toLocaleString()}枚（1周 ${dur}）`;
    if (preparedImage.note) {
      sendImageNote.textContent = preparedImage.note;
      sendImageNote.hidden = false;
    } else {
      sendImageNote.hidden = true;
    }
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('画像を読み込めませんでした。別の画像をお試しください。'));
      };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, mimeType, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    });
  }

  async function encodeCanvasBestFormat(canvas, quality) {
    let blob = await canvasToBlob(canvas, 'image/webp', quality);
    if (!blob || blob.type !== 'image/webp') {
      blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    }
    return blob;
  }

  function getSupportedDirectMime(type) {
    if (type === 'image/webp') return { mimeType: 'image/webp', label: 'WebP' };
    if (type === 'image/jpeg' || type === 'image/jpg') return { mimeType: 'image/jpeg', label: 'JPEG' };
    if (type === 'image/png') return { mimeType: 'image/png', label: 'PNG' };
    return null;
  }

  async function compressSelectedImage() {
    if (!selectedImageFile) return;

    const jobId = ++compressJobId;
    const preset = IMAGE_PRESETS[selectedPreset] || IMAGE_PRESETS.standard;
    const grayscale = sendImageGrayscale.checked;

    preparedImage = null;
    sendImagePicker.hidden = true;
    sendImagePreviewCard.hidden = false;
    sendImageMeta.textContent = '画像を準備中...';
    sendImageNote.hidden = true;
    showSendError('');

    try {
      const img = await loadImageFromFile(selectedImageFile);
      if (jobId !== compressJobId) return;

      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;

      // Original mode: lossless passthrough when format is supported, color, and within 2.25MB protocol limit
      const directMime = getSupportedDirectMime(selectedImageFile.type);
      if (
        preset.original &&
        !grayscale &&
        directMime &&
        selectedImageFile.size > 0 &&
        selectedImageFile.size <= Protocol.MAX_IMAGE_BYTES
      ) {
        const buf = await selectedImageFile.arrayBuffer();
        if (jobId !== compressJobId) return;

        const bytes = new Uint8Array(buf);
        const totalPayloadBytes = Protocol.IMAGE_ENVELOPE_BYTES + bytes.length;
        const totalFrames = Math.max(1, Math.ceil(totalPayloadBytes / Protocol.MAX_PAYLOAD_BYTES));

        preparedImage = {
          bytes,
          mimeType: directMime.mimeType,
          label: `${directMime.label}・原画`,
          width: srcW,
          height: srcH,
          totalFrames,
          note: '元ファイルをリサイズ・再圧縮せず無劣化のまま送信します。',
        };

        if (sendPreviewObjectUrl) URL.revokeObjectURL(sendPreviewObjectUrl);
        sendPreviewObjectUrl = URL.createObjectURL(selectedImageFile);
        sendImagePreview.src = sendPreviewObjectUrl;
        updatePreparedImageMeta();
        return;
      }

      // Render to Canvas (either scaled preset or high-res original auto-fit / grayscale)
      let targetMaxDim = preset.original ? Math.max(srcW, srcH) : preset.maxDim;
      if (preset.original && selectedImageFile.size > Protocol.MAX_IMAGE_BYTES) {
        targetMaxDim = Math.min(targetMaxDim, 1600);
      }

      let blob = null;
      let outW = srcW;
      let outH = srcH;
      const qualitySteps = preset.original ? [0.92, 0.84, 0.74, 0.62] : [preset.quality];

      for (let attempt = 0; attempt < qualitySteps.length; attempt++) {
        const q = qualitySteps[attempt];
        const dimCap = attempt >= 2 ? Math.min(targetMaxDim, 1200) : targetMaxDim;
        const scale = Math.min(1, dimCap / Math.max(srcW, srcH));
        outW = Math.max(1, Math.round(srcW * scale));
        outH = Math.max(1, Math.round(srcH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d', { willReadFrequently: grayscale });

        // White background prevents dark transparency artifacts when encoding
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, 0, 0, outW, outH);

        if (grayscale) {
          const imgData = ctx.getImageData(0, 0, outW, outH);
          const d = imgData.data;
          for (let i = 0; i < d.length; i += 4) {
            const y = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
            d[i] = y;
            d[i + 1] = y;
            d[i + 2] = y;
          }
          ctx.putImageData(imgData, 0, 0);
        }

        blob = await encodeCanvasBestFormat(canvas, q);
        if (jobId !== compressJobId) return;
        if (blob && blob.size <= Protocol.MAX_IMAGE_BYTES) break;
      }

      if (!blob || blob.size === 0) {
        throw new Error('画像の圧縮に失敗しました。');
      }
      if (blob.size > Protocol.MAX_IMAGE_BYTES) {
        throw new Error('画像サイズが送信上限（約2.25MB）を超えています。「高画質」または「標準」をお選びください。');
      }

      const buf = await blob.arrayBuffer();
      if (jobId !== compressJobId) return;

      const bytes = new Uint8Array(buf);
      const mimeType = blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
      const label = mimeType === 'image/webp' ? 'WebP' : 'JPEG';
      const totalPayloadBytes = Protocol.IMAGE_ENVELOPE_BYTES + bytes.length;
      const totalFrames = Math.max(1, Math.ceil(totalPayloadBytes / Protocol.MAX_PAYLOAD_BYTES));

      let note = '';
      if (preset.original) {
        note = grayscale
          ? '元解像度のまま白黒高画質で変換しています。'
          : '元ファイルが大きいため、プロトコル上限（2.25MB）内に収まるよう高画質最適化しました。';
      }

      preparedImage = {
        bytes,
        mimeType,
        label,
        width: outW,
        height: outH,
        totalFrames,
        note,
      };

      if (sendPreviewObjectUrl) {
        URL.revokeObjectURL(sendPreviewObjectUrl);
      }
      sendPreviewObjectUrl = URL.createObjectURL(blob);
      sendImagePreview.src = sendPreviewObjectUrl;

      updatePreparedImageMeta();
    } catch (err) {
      if (jobId !== compressJobId) return;
      preparedImage = null;
      sendImagePicker.hidden = false;
      sendImagePreviewCard.hidden = true;
      showSendError(err.message || '画像の処理に失敗しました。');
    }
  }

  function setSendInterval(ms) {
    const clamped = Math.max(INTERVAL_MIN, Math.min(INTERVAL_MAX, Math.round(ms / INTERVAL_STEP) * INTERVAL_STEP));
    sendIntervalMs = clamped;
    sendIntervalRange.value = String(clamped);
    sendIntervalLabel.textContent = `${clamped} ms`;
    sendLiveIntervalRange.value = String(clamped);
    sendLiveIntervalLabel.textContent = `${clamped}ms`;
    updatePreparedImageMeta();
  }

  function showSendError(message) {
    sendErrorMsg.textContent = message;
    sendErrorMsg.hidden = !message;
  }

  function renderCurrentSendFrame() {
    if (!isSending || !sendPayload) return;
    const frame = sendPayload.getFrame(sendFrameIdx);
    Protocol.renderFrameToCanvas(sendGridCanvas, frame);

    const displayIndex = sendFrameIdx + 1;
    const total = sendPayload.totalFrames;
    sendFrameCounter.textContent = `${displayIndex.toLocaleString()} / ${total.toLocaleString()}`;
    sendProgressFill.style.width = `${(displayIndex / total) * 100}%`;
    if (!sendSeekRow.hidden) {
      sendSeekRange.value = String(sendFrameIdx);
    }
  }

  function scheduleNextSendTick() {
    if (!isSending || !sendPayload) return;
    if (sendTimerId !== null) {
      window.clearTimeout(sendTimerId);
      sendTimerId = null;
    }
    if (sendPayload.totalFrames <= 1) return;

    sendTimerId = window.setTimeout(() => {
      if (!isSending || !sendPayload) return;
      sendFrameIdx = (sendFrameIdx + 1) % sendPayload.totalFrames;
      renderCurrentSendFrame();
      scheduleNextSendTick();
    }, sendIntervalMs);
  }

  function jumpToSendFrame(index) {
    if (!isSending || !sendPayload || sendPayload.totalFrames <= 1) return;
    const total = sendPayload.totalFrames;
    sendFrameIdx = Math.max(0, Math.min(total - 1, index));
    renderCurrentSendFrame();
    scheduleNextSendTick();
  }

  function seekSendFrame(delta) {
    if (!isSending || !sendPayload || sendPayload.totalFrames <= 1) return;
    const total = sendPayload.totalFrames;
    sendFrameIdx = (((sendFrameIdx + delta) % total) + total) % total;
    renderCurrentSendFrame();
    scheduleNextSendTick();
  }

  function startSending() {
    showSendError('');

    if (sendMode === 'text') {
      const text = sendTextInput.value;
      if (text.length === 0) {
        showSendError('送信するテキストを入力してください。');
        sendTextInput.focus();
        return;
      }
      try {
        sendPayload = Protocol.createTextStream(text);
      } catch (err) {
        showSendError(err.message || 'データのエンコードに失敗しました。');
        return;
      }
      sendTypeLabel.textContent = 'テキスト送信中';
      sendByteSummary.textContent = `${formatBytes(sendPayload.totalBytes)}（${sendPayload.totalFrames.toLocaleString()}枚）`;
    } else {
      if (!preparedImage) {
        showSendError('送信する画像を選択してください。');
        return;
      }
      try {
        sendPayload = Protocol.createImageStream(preparedImage.bytes, preparedImage.mimeType);
      } catch (err) {
        showSendError(err.message || '画像データのエンコードに失敗しました。');
        return;
      }
      sendTypeLabel.textContent = `画像送信中 (${preparedImage.label})`;
      sendByteSummary.textContent =
        `${formatBytes(preparedImage.bytes.length)}（${sendPayload.totalFrames.toLocaleString()}枚）`;
    }

    isSending = true;
    sendFrameIdx = 0;
    sendSetupPanel.hidden = true;
    sendActivePanel.hidden = false;

    const showSeek = sendPayload.totalFrames > 10;
    sendSeekRow.hidden = !showSeek;
    if (showSeek) {
      sendSeekRange.min = '0';
      sendSeekRange.max = String(sendPayload.totalFrames - 1);
      sendSeekRange.value = '0';
    }

    renderCurrentSendFrame();
    scheduleNextSendTick();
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

  function frameToBucketIndex(frameIndex) {
    return Math.min(
      BUCKET_MAP_COUNT - 1,
      Math.floor((frameIndex * BUCKET_MAP_COUNT) / activeTotalFrames)
    );
  }

  function getDotClassForState(dotIdx) {
    if (frameMapBucketMode) {
      const got = bucketReceivedCounts[dotIdx];
      const total = bucketTotals[dotIdx];
      if (got >= total && total > 0) return 'frame-dot frame-dot--ok';
      if (got > 0) return 'frame-dot frame-dot--partial';
      return 'frame-dot';
    }
    return receivedFrames.has(dotIdx) ? 'frame-dot frame-dot--ok' : 'frame-dot';
  }

  function rebuildFrameMap(totalFrames) {
    receiveFrameMap.innerHTML = '';
    receiveFrameMap.className = 'frame-map';
    frameDotElements = [];
    lastHighlightedDotIdx = -1;
    frameMapBucketMode = false;
    bucketReceivedCounts = null;
    bucketTotals = null;

    if (totalFrames <= 0) return;

    if (totalFrames > BUCKET_MAP_THRESHOLD) {
      // High-frame-count mode (e.g. high-res / original image): 200 bucket tiles for O(1) 60fps UI
      frameMapBucketMode = true;
      bucketReceivedCounts = new Uint16Array(BUCKET_MAP_COUNT);
      bucketTotals = new Uint16Array(BUCKET_MAP_COUNT);
      for (let i = 0; i < totalFrames; i++) {
        const b = Math.min(BUCKET_MAP_COUNT - 1, Math.floor((i * BUCKET_MAP_COUNT) / totalFrames));
        bucketTotals[b]++;
      }
      receiveFrameMap.classList.add('frame-map--dense');

      const frag = document.createDocumentFragment();
      for (let b = 0; b < BUCKET_MAP_COUNT; b++) {
        const dot = document.createElement('span');
        dot.className = 'frame-dot';
        frameDotElements.push(dot);
        frag.appendChild(dot);
      }
      receiveFrameMap.appendChild(frag);
      return;
    }

    if (totalFrames > 300) {
      receiveFrameMap.classList.add('frame-map--ultra');
    } else if (totalFrames > 100) {
      receiveFrameMap.classList.add('frame-map--dense');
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

  function updateMissingFramesUI() {
    if (activeTotalFrames <= 1) {
      receiveMissingRow.hidden = true;
      return;
    }
    const missingCount = activeTotalFrames - receivedFrames.size;
    if (missingCount > 0 && missingCount <= 12) {
      const missingNums = [];
      for (let i = 0; i < activeTotalFrames; i++) {
        if (!receivedFrames.has(i)) missingNums.push(`#${i + 1}`);
      }
      receiveMissingRow.textContent = `未受信（残り${missingCount}枚）: ${missingNums.join(', ')}`;
      receiveMissingRow.hidden = false;
    } else {
      receiveMissingRow.hidden = true;
    }
  }

  function updateReceiveProgressUI(justReceivedIdx, isNewFrame) {
    if (activeTotalFrames <= 0) {
      receiveProgressText.textContent = '0 / -- フレーム';
      receiveProgressFill.style.width = '0%';
      receiveMissingRow.hidden = true;
      return;
    }

    const got = receivedFrames.size;
    const pct = Math.round((got / activeTotalFrames) * 100);
    receiveProgressText.textContent =
      `${got.toLocaleString()} / ${activeTotalFrames.toLocaleString()} フレーム (${pct}%)`;
    receiveProgressFill.style.width = `${pct}%`;

    if (frameDotElements.length > 0 && justReceivedIdx >= 0) {
      const dotIdx = frameMapBucketMode ? frameToBucketIndex(justReceivedIdx) : justReceivedIdx;
      if (frameMapBucketMode && isNewFrame) {
        bucketReceivedCounts[dotIdx]++;
      }
      if (lastHighlightedDotIdx >= 0 && lastHighlightedDotIdx < frameDotElements.length) {
        frameDotElements[lastHighlightedDotIdx].className = getDotClassForState(lastHighlightedDotIdx);
      }
      if (dotIdx >= 0 && dotIdx < frameDotElements.length) {
        frameDotElements[dotIdx].className = 'frame-dot frame-dot--recent';
        lastHighlightedDotIdx = dotIdx;
      }
    }

    updateMissingFramesUI();
  }

  function resetReceiveSession() {
    activeSessionId = null;
    activePayloadType = null;
    activeTotalFrames = 0;
    receivedFrames.clear();
    frameDotElements = [];
    frameMapBucketMode = false;
    bucketReceivedCounts = null;
    bucketTotals = null;
    lastHighlightedDotIdx = -1;
    validReadCount = 0;
    crcMissCount = 0;
    isCompleted = false;
    completedText = '';
    completedImage = null;
    lastLockTimestamp = 0;
    revokeReceivedImageUrl();

    receiveFrameMap.innerHTML = '';
    receiveFrameMap.className = 'frame-map';
    receiveMissingRow.hidden = true;
    receiveProgressPanel.hidden = false;
    receiveResultPanel.hidden = true;
    receiveResultTextBox.hidden = false;
    receiveResultImageBox.hidden = true;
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
      frame.totalFrames !== activeTotalFrames ||
      frame.payloadType !== activePayloadType
    ) {
      activeSessionId = frame.sessionId;
      activePayloadType = frame.payloadType;
      activeTotalFrames = frame.totalFrames;
      receivedFrames.clear();
      rebuildFrameMap(activeTotalFrames);
    }

    const isNewFrame = !receivedFrames.has(frame.frameIndex);
    if (isNewFrame) {
      receivedFrames.set(frame.frameIndex, frame.payload);
    }

    const receivingLabel = activePayloadType === 'image' ? '画像受信中' : 'テキスト受信中';
    setReceiveBadge('receiving', receivingLabel);
    updateReceiveProgressUI(frame.frameIndex, isNewFrame);

    // Check completion
    if (receivedFrames.size === activeTotalFrames) {
      if (activePayloadType === 'image') {
        const assembled = Protocol.assembleFramesToImage(receivedFrames, activeTotalFrames);
        if (assembled && !assembled.error) {
          completeImageReception(assembled, activeTotalFrames);
        } else {
          // Extremely rare whole-image CRC-32 mismatch: clear and re-read cleanly
          receivedFrames.clear();
          rebuildFrameMap(activeTotalFrames);
          updateReceiveProgressUI(-1, false);
          receiveDiagText.textContent = '画像チェックサム不一致のため再受信しています...';
        }
      } else {
        const assembled = Protocol.assembleFramesToText(receivedFrames, activeTotalFrames);
        if (assembled) {
          completeTextReception(assembled.text, assembled.totalBytes, activeTotalFrames);
        }
      }
    }
  }

  function completeTextReception(text, totalBytes, totalFrames) {
    isCompleted = true;
    completedText = text;
    completedImage = null;

    stopReceiverCamera();

    setReceiveBadge('done', '受信完了');
    receiveResultBadge.textContent = 'テキスト受信完了';
    cameraSection.hidden = true;
    receiveProgressPanel.hidden = true;
    receiveResultPanel.hidden = false;
    receiveResultTextBox.hidden = false;
    receiveResultImageBox.hidden = true;

    receivedTextOutput.value = text;
    receiveResultMeta.textContent = `全 ${totalFrames} フレーム / ${totalBytes.toLocaleString()} バイト`;

    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate(35);
    }
  }

  function completeImageReception(assembled, totalFrames) {
    isCompleted = true;
    completedText = '';
    const blob = new Blob([assembled.bytes], { type: assembled.mimeType });
    completedImage = {
      blob,
      mimeType: assembled.mimeType,
      ext: assembled.ext,
      label: assembled.label,
      totalBytes: assembled.totalBytes,
    };

    stopReceiverCamera();

    setReceiveBadge('done', '受信完了');
    receiveResultBadge.textContent = '画像受信完了';
    cameraSection.hidden = true;
    receiveProgressPanel.hidden = true;
    receiveResultPanel.hidden = false;
    receiveResultTextBox.hidden = true;
    receiveResultImageBox.hidden = false;

    revokeReceivedImageUrl();
    receivedImageObjectUrl = URL.createObjectURL(blob);
    receivedImagePreview.src = receivedImageObjectUrl;
    receiveResultMeta.textContent =
      `全 ${totalFrames} フレーム / ${formatBytes(assembled.totalBytes)} (${assembled.label})`;

    // Update meta with actual pixel dimensions once loaded
    receivedImagePreview.onload = () => {
      if (receivedImagePreview.naturalWidth > 0) {
        receiveResultMeta.textContent =
          `${receivedImagePreview.naturalWidth}×${receivedImagePreview.naturalHeight} ` +
          `${assembled.label} / ${formatBytes(assembled.totalBytes)} (${totalFrames}枚)`;
      }
    };

    // Show Web Share button on Android Chrome if file sharing is supported
    let canShareFile = false;
    try {
      if (typeof File !== 'undefined' && navigator.canShare) {
        const testFile = new File([blob], makeTimestampName(assembled.ext), {
          type: assembled.mimeType,
        });
        canShareFile = navigator.canShare({ files: [testFile] });
      }
    } catch (_err) {
      canShareFile = false;
    }

    btnShareImage.hidden = !canShareFile;
    receiveImageActions.classList.toggle('result-actions--single', !canShareFile);

    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate([30, 50, 30]);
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
        const typeTag = result.frame.payloadType === 'image' ? '画像' : 'テキスト';
        cameraGuideLabel.textContent =
          `${typeTag} #${result.frame.frameIndex + 1} / ${result.frame.totalFrames} 読取OK`;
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
  // Clipboard Copy, File Download, and Image Share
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

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function saveReceivedTextFile() {
    const text = completedText || receivedTextOutput.value;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, makeTimestampName('txt'));
  }

  function saveReceivedImageFile() {
    if (!completedImage) return;
    triggerBlobDownload(completedImage.blob, makeTimestampName(completedImage.ext));
  }

  async function shareReceivedImage() {
    if (!completedImage || !navigator.share) return;
    try {
      const file = new File([completedImage.blob], makeTimestampName(completedImage.ext), {
        type: completedImage.mimeType,
      });
      await navigator.share({
        title: 'Goma Beam 受信画像',
        files: [file],
      });
    } catch (_err) {
      // User cancelled share sheet
    }
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================
  btnGoSend.addEventListener('click', () => showScreen('send'));
  btnGoReceive.addEventListener('click', () => showScreen('receive'));

  btnSendBack.addEventListener('click', () => showScreen('home'));
  btnReceiveBack.addEventListener('click', () => showScreen('home'));

  tabSendText.addEventListener('click', () => setSendMode('text'));
  tabSendImage.addEventListener('click', () => setSendMode('image'));

  sendTextInput.addEventListener('input', () => {
    updateSendMeta();
    if (sendErrorMsg.hidden === false) showSendError('');
  });

  function handleImageFileChange(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    selectedImageFile = file;
    e.target.value = '';
    compressSelectedImage();
  }

  sendImageInput.addEventListener('change', handleImageFileChange);
  sendImageChangeInput.addEventListener('change', handleImageFileChange);

  presetButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedPreset = btn.dataset.preset || 'standard';
      presetButtons.forEach((b) =>
        b.classList.toggle('preset-btn--active', b === btn)
      );
      if (selectedImageFile) {
        compressSelectedImage();
      }
    });
  });

  sendImageGrayscale.addEventListener('change', () => {
    if (selectedImageFile) {
      compressSelectedImage();
    }
  });

  sendIntervalRange.addEventListener('input', (e) => setSendInterval(Number(e.target.value)));
  sendLiveIntervalRange.addEventListener('input', (e) => setSendInterval(Number(e.target.value)));

  btnIntervalDec.addEventListener('click', () => setSendInterval(sendIntervalMs - INTERVAL_STEP));
  btnIntervalInc.addEventListener('click', () => setSendInterval(sendIntervalMs + INTERVAL_STEP));
  btnLiveIntervalDec.addEventListener('click', () => setSendInterval(sendIntervalMs - INTERVAL_STEP));
  btnLiveIntervalInc.addEventListener('click', () => setSendInterval(sendIntervalMs + INTERVAL_STEP));

  btnSeekPrev.addEventListener('click', () => seekSendFrame(-10));
  btnSeekNext.addEventListener('click', () => seekSendFrame(10));
  sendSeekRange.addEventListener('input', (e) => jumpToSendFrame(Number(e.target.value)));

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
  btnSaveImage.addEventListener('click', saveReceivedImageFile);
  btnShareImage.addEventListener('click', shareReceivedImage);
  btnReceiveAnother.addEventListener('click', () => {
    resetReceiveSession();
    startReceiverCamera();
  });

  // Initialize default values
  setSendMode('text');
  setSendInterval(300);
  updateSendMeta();
})();
