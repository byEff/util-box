const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const previewCanvas = $('#previewCanvas');
const exportCanvas = document.createElement('canvas');
const fileInput = $('#fileInput');
const dropZone = $('#dropZone');
const processing = $('#processing');
const downloadButton = $('#downloadButton');

const defaults = {
  enabled: true,
  text: '© util box',
  fontSize: 36,
  opacity: 65,
  color: '#ffffff',
  position: 'bottom-right',
  mode: 'single',
  quality: 80,
  format: 'original',
  preview: 'watermarked'
};

const state = { ...defaults };
let sourceImage = null;
let originalBytes = 0;
let originalType = 'image/jpeg';
let currentFileName = '山间清晨.jpg';
let outputBlob = null;
let estimateTimer = null;
let estimateVersion = 0;
let toastTimer = null;

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function showToast(message) {
  const toast = $('#toast');
  toast.querySelector('span').textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 2600);
}

function updateRange(input) {
  const progress = ((Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min))) * 100;
  input.style.setProperty('--range-progress', `${progress}%`);
}

function getExportType() {
  if (state.format !== 'original') return state.format;
  return ['image/jpeg', 'image/png', 'image/webp'].includes(originalType) ? originalType : 'image/jpeg';
}

function drawWatermark(ctx, width, height) {
  if (!state.enabled || !state.text.trim()) return;

  const fontSize = state.fontSize;
  ctx.save();
  ctx.globalAlpha = state.opacity / 100;
  ctx.fillStyle = state.color;
  ctx.font = `600 ${fontSize}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
  ctx.shadowColor = state.color.toLowerCase() === '#ffffff' ? 'rgba(0, 0, 0, 0.28)' : 'rgba(255, 255, 255, 0.2)';
  ctx.shadowBlur = Math.max(2, fontSize / 9);
  ctx.shadowOffsetY = Math.max(1, fontSize / 24);

  if (state.mode === 'tile') {
    const textWidth = ctx.measureText(state.text).width;
    const stepX = Math.max(textWidth + fontSize * 2.4, fontSize * 6);
    const stepY = fontSize * 4.3;
    const diagonal = Math.sqrt(width * width + height * height);
    ctx.translate(width / 2, height / 2);
    ctx.rotate(-24 * Math.PI / 180);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let row = 0;
    for (let y = -diagonal; y <= diagonal; y += stepY) {
      const offset = row % 2 ? stepX / 2 : 0;
      for (let x = -diagonal; x <= diagonal; x += stepX) {
        ctx.fillText(state.text, x + offset, y);
      }
      row++;
    }
    ctx.restore();
    return;
  }

  const margin = Math.max(fontSize * 0.9, Math.min(width, height) * 0.035);
  const [vertical, horizontal] = state.position.split('-');
  let x;
  let y;

  if (horizontal === 'left') {
    x = margin;
    ctx.textAlign = 'left';
  } else if (horizontal === 'right') {
    x = width - margin;
    ctx.textAlign = 'right';
  } else {
    x = width / 2;
    ctx.textAlign = 'center';
  }

  if (vertical === 'top') {
    y = margin;
    ctx.textBaseline = 'top';
  } else if (vertical === 'middle') {
    y = height / 2;
    ctx.textBaseline = 'middle';
  } else if (vertical === 'bottom') {
    y = height - margin;
    ctx.textBaseline = 'bottom';
  } else {
    y = height / 2;
    ctx.textBaseline = 'middle';
  }

  ctx.fillText(state.text, x, y);
  ctx.restore();
}

function paintCanvas(canvas, showWatermark) {
  if (!sourceImage) return;
  const width = sourceImage.naturalWidth;
  const height = sourceImage.naturalHeight;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(sourceImage, 0, 0, width, height);
  if (showWatermark) drawWatermark(ctx, width, height);
}

function createOutputBlob() {
  return new Promise((resolve, reject) => {
    const type = getExportType();
    const quality = type === 'image/png' ? undefined : state.quality / 100;
    exportCanvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('图片处理失败，请尝试其他图片或格式。'));
    }, type, quality);
  });
}

function updateEstimate(blob) {
  outputBlob = blob;
  $('#outputSize').textContent = formatSize(blob.size);
  $('#originalSummary').textContent = `原始大小 ${formatSize(originalBytes)}`;
  const ratio = originalBytes ? blob.size / originalBytes : 1;
  $('#sizeBarFill').style.width = `${Math.min(ratio * 100, 100)}%`;

  const savingBadge = $('#savingBadge');
  if (blob.size < originalBytes) {
    const saved = Math.max(1, Math.round((1 - ratio) * 100));
    savingBadge.textContent = `节省 ${saved}%`;
    savingBadge.style.color = '';
    savingBadge.style.background = '';
    $('#savedSummary').textContent = `减少 ${formatSize(originalBytes - blob.size)}`;
  } else if (blob.size === originalBytes) {
    savingBadge.textContent = '大小不变';
    $('#savedSummary').textContent = '当前质量已很合适';
  } else {
    savingBadge.textContent = '高质量输出';
    savingBadge.style.color = '#8a6d37';
    savingBadge.style.background = '#f4ead8';
    $('#savedSummary').textContent = '保留了更多图片细节';
  }
  downloadButton.disabled = false;
}

function scheduleEstimate() {
  if (!sourceImage) return;
  clearTimeout(estimateTimer);
  const version = ++estimateVersion;
  processing.classList.add('visible');
  downloadButton.disabled = true;
  estimateTimer = setTimeout(async () => {
    try {
      const blob = await createOutputBlob();
      if (version !== estimateVersion) return;
      updateEstimate(blob);
    } catch (error) {
      showToast(error.message);
      $('#outputSize').textContent = '处理失败';
    } finally {
      if (version === estimateVersion) processing.classList.remove('visible');
    }
  }, 180);
}

function render(estimate = true) {
  if (!sourceImage) return;
  paintCanvas(previewCanvas, state.preview === 'original' ? false : true);
  paintCanvas(exportCanvas, true);
  if (estimate) scheduleEstimate();
}

function updateCompressionUI() {
  $('#qualityValue').textContent = `${state.quality}%`;
  updateRange($('#quality'));
  const type = getExportType();
  const qualityInput = $('#quality');
  qualityInput.disabled = type === 'image/png';
  qualityInput.style.opacity = type === 'image/png' ? '.45' : '1';
  if (type === 'image/png') $('#qualityHint').textContent = 'PNG 无损压缩';
  else if (state.quality <= 40) $('#qualityHint').textContent = '体积小 · 适合预览';
  else if (state.quality <= 70) $('#qualityHint').textContent = '较小体积 · 清晰度适中';
  else if (state.quality <= 85) $('#qualityHint').textContent = '推荐 · 清晰度良好';
  else $('#qualityHint').textContent = '高质量 · 体积较大';
}

function syncControls() {
  $('#watermarkEnabled').checked = state.enabled;
  $('#watermarkControls').classList.toggle('disabled', !state.enabled);
  $('#watermarkText').value = state.text;
  $('#fontSize').value = state.fontSize;
  $('#fontSizeValue').textContent = `${state.fontSize} px`;
  $('#opacity').value = state.opacity;
  $('#opacityValue').textContent = `${state.opacity}%`;
  $('#quality').value = state.quality;
  $('#outputFormat').value = state.format;
  $('#customColor').value = state.color;
  updateRange($('#fontSize'));
  updateRange($('#opacity'));
  updateCompressionUI();

  $$('#positionGrid button').forEach((button) => button.classList.toggle('active', button.dataset.position === state.position));
  $$('#watermarkMode button').forEach((button) => button.classList.toggle('active', button.dataset.mode === state.mode));
  $$('.preview-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.preview === state.preview));
  $$('.color-swatch').forEach((button) => button.classList.toggle('active', button.dataset.color.toLowerCase() === state.color.toLowerCase()));

  const status = $('#watermarkStatus');
  status.classList.toggle('disabled', !state.enabled);
  status.innerHTML = `<i></i>${state.enabled ? '水印已开启' : '水印已关闭'}`;
}

function updateImageMeta() {
  $('#fileName').textContent = currentFileName;
  $('#fileName').title = currentFileName;
  $('#imageDimensions').textContent = `${sourceImage.naturalWidth} × ${sourceImage.naturalHeight} px`;
  $('#originalSize').textContent = formatSize(originalBytes);
}

function loadImage(src, meta) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      sourceImage = image;
      originalBytes = meta.size;
      originalType = meta.type;
      currentFileName = meta.name;
      outputBlob = null;
      updateImageMeta();
      updateCompressionUI();
      render();
      resolve();
    };
    image.onerror = () => reject(new Error('无法读取这张图片，请换一张试试。'));
    image.src = src;
  });
}

function handleFile(file) {
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    showToast('请选择 JPG、PNG 或 WebP 格式的图片');
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    showToast('图片不能超过 20MB，请选择较小的图片');
    return;
  }
  const url = URL.createObjectURL(file);
  loadImage(url, { size: file.size, type: file.type, name: file.name })
    .then(() => {
      URL.revokeObjectURL(url);
      showToast('图片添加成功');
    })
    .catch((error) => {
      URL.revokeObjectURL(url);
      showToast(error.message);
    });
}

function createSampleImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 800;
  const ctx = canvas.getContext('2d');

  const sky = ctx.createLinearGradient(0, 0, 0, 650);
  sky.addColorStop(0, '#b8d5d1');
  sky.addColorStop(.52, '#e4ddc3');
  sky.addColorStop(1, '#e7c796');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 1200, 800);

  const glow = ctx.createRadialGradient(825, 214, 5, 825, 214, 180);
  glow.addColorStop(0, 'rgba(255,244,198,.8)');
  glow.addColorStop(1, 'rgba(255,235,180,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(610, 0, 430, 430);
  ctx.fillStyle = '#f7e8b5';
  ctx.beginPath();
  ctx.arc(825, 214, 55, 0, Math.PI * 2);
  ctx.fill();

  function mountain(points, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    points.slice(1).forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.closePath();
    ctx.fill();
  }

  mountain([[0,490],[120,390],[220,435],[360,292],[440,380],[520,330],[690,490],[820,390],[920,430],[1070,330],[1200,430],[1200,800],[0,800]], '#8ca7a0');
  mountain([[0,555],[155,438],[290,535],[470,365],[625,520],[775,410],[920,525],[1080,405],[1200,500],[1200,800],[0,800]], '#647f76');
  mountain([[0,610],[160,500],[290,585],[430,468],[560,590],[760,480],[925,570],[1080,475],[1200,555],[1200,800],[0,800]], '#3d6256');

  ctx.fillStyle = 'rgba(225,224,192,.28)';
  ctx.beginPath();
  ctx.moveTo(0, 530);
  ctx.bezierCurveTo(250, 490, 380, 600, 640, 550);
  ctx.bezierCurveTo(850, 510, 1010, 575, 1200, 520);
  ctx.lineTo(1200, 610);
  ctx.bezierCurveTo(930, 635, 790, 570, 520, 625);
  ctx.bezierCurveTo(260, 670, 150, 570, 0, 620);
  ctx.closePath();
  ctx.fill();

  mountain([[0,655],[180,565],[330,640],[500,555],[700,660],[880,550],[1040,630],[1200,570],[1200,800],[0,800]], '#254b40');
  mountain([[0,720],[180,640],[340,705],[515,625],[700,735],[900,625],[1060,700],[1200,650],[1200,800],[0,800]], '#173b32');

  function pine(x, y, size, color) {
    ctx.fillStyle = color;
    ctx.fillRect(x - size * .025, y - size * .1, size * .05, size * .55);
    for (let i = 0; i < 4; i++) {
      const top = y - size + i * size * .2;
      const half = size * (.14 + i * .065);
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x - half, top + size * .43);
      ctx.lineTo(x + half, top + size * .43);
      ctx.closePath();
      ctx.fill();
    }
  }

  const trees = [[40,690,160],[110,700,125],[195,680,190],[278,720,120],[960,690,160],[1025,700,210],[1120,690,155],[1180,715,190],[875,720,100],[340,730,90]];
  trees.forEach(([x, y, size], index) => pine(x, y, size, index % 2 ? '#102f28' : '#14372e'));

  const foreground = ctx.createLinearGradient(0, 660, 0, 800);
  foreground.addColorStop(0, 'rgba(19,50,40,0)');
  foreground.addColorStop(1, '#0e2c25');
  ctx.fillStyle = foreground;
  ctx.fillRect(0, 640, 1200, 160);

  for (let i = 0; i < 9000; i++) {
    const x = Math.random() * 1200;
    const y = Math.random() * 800;
    ctx.fillStyle = Math.random() > .5 ? 'rgba(255,255,255,.025)' : 'rgba(0,0,0,.025)';
    ctx.fillRect(x, y, 1.5, 1.5);
  }

  return canvas.toDataURL('image/jpeg', .92);
}

async function loadSample() {
  const dataUrl = createSampleImage();
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  await loadImage(dataUrl, { size: blob.size, type: 'image/jpeg', name: '山间清晨.jpg' });
}

$('#replaceButton').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  handleFile(fileInput.files[0]);
  fileInput.value = '';
});

let dragDepth = 0;
dropZone.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth++;
  dropZone.classList.add('dragging');
});
dropZone.addEventListener('dragover', (event) => event.preventDefault());
dropZone.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth--;
  if (dragDepth <= 0) {
    dragDepth = 0;
    dropZone.classList.remove('dragging');
  }
});
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove('dragging');
  handleFile(event.dataTransfer.files[0]);
});

$('#watermarkEnabled').addEventListener('change', (event) => {
  state.enabled = event.target.checked;
  syncControls();
  render();
});
$('#watermarkText').addEventListener('input', (event) => {
  state.text = event.target.value;
  render();
});
$('#fontSize').addEventListener('input', (event) => {
  state.fontSize = Number(event.target.value);
  $('#fontSizeValue').textContent = `${state.fontSize} px`;
  updateRange(event.target);
  render();
});
$('#opacity').addEventListener('input', (event) => {
  state.opacity = Number(event.target.value);
  $('#opacityValue').textContent = `${state.opacity}%`;
  updateRange(event.target);
  render();
});
$('#positionGrid').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  state.position = button.dataset.position;
  syncControls();
  render();
});
$('#colorOptions').addEventListener('click', (event) => {
  const button = event.target.closest('.color-swatch');
  if (!button) return;
  state.color = button.dataset.color;
  syncControls();
  render();
});
$('#customColor').addEventListener('input', (event) => {
  state.color = event.target.value;
  $$('.color-swatch').forEach((button) => button.classList.remove('active'));
  render();
});
$('#watermarkMode').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  state.mode = button.dataset.mode;
  syncControls();
  render();
});
$$('.preview-tabs button').forEach((button) => {
  button.addEventListener('click', () => {
    state.preview = button.dataset.preview;
    syncControls();
    render(false);
  });
});
$('#quality').addEventListener('input', (event) => {
  state.quality = Number(event.target.value);
  updateCompressionUI();
  render();
});
$('#outputFormat').addEventListener('change', (event) => {
  state.format = event.target.value;
  updateCompressionUI();
  render();
});

$('#resetButton').addEventListener('click', () => {
  Object.assign(state, defaults);
  syncControls();
  render();
  showToast('设置已恢复默认值');
});
$('#sampleButton').addEventListener('click', () => {
  loadSample().then(() => showToast('已恢复示例图片')).catch((error) => showToast(error.message));
});

downloadButton.addEventListener('click', async () => {
  if (!sourceImage) return;
  downloadButton.disabled = true;
  try {
    const blob = await createOutputBlob();
    outputBlob = blob;
    updateEstimate(blob);
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[getExportType()];
    const baseName = currentFileName.replace(/\.[^.]+$/, '') || '图片';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${baseName}_utilbox.${extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('图片已处理好，开始下载');
  } catch (error) {
    showToast(error.message);
  } finally {
    downloadButton.disabled = false;
  }
});

function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', open);
  $('#menuButton').setAttribute('aria-expanded', String(open));
}

$('#menuButton').addEventListener('click', () => setSidebarOpen(!document.body.classList.contains('sidebar-open')));
$('#sidebarOverlay').addEventListener('click', () => setSidebarOpen(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setSidebarOpen(false);
});
window.addEventListener('resize', () => {
  if (window.innerWidth > 1080) setSidebarOpen(false);
});

$$('[data-sidebar-target]').forEach((button) => {
  button.addEventListener('click', () => {
    const target = button.dataset.sidebarTarget;
    $$('[data-sidebar-target]').forEach((item) => {
      item.classList.toggle('active', item === button);
      if (item === button) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    setSidebarOpen(false);

    if (target === 'workspace') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    const section = target === 'watermark' ? $('#watermarkSection') : $('#compressionSection');
    section.scrollIntoView({ behavior: 'smooth', block: 'center' });
    section.classList.remove('focus-highlight');
    requestAnimationFrame(() => section.classList.add('focus-highlight'));
    setTimeout(() => section.classList.remove('focus-highlight'), 1250);
    if (target === 'convert') setTimeout(() => $('#outputFormat').focus(), 450);
  });
});

const guideDialog = $('#guideDialog');
['#guideNav', '#helpButton', '#footerGuide'].forEach((selector) => {
  $(selector).addEventListener('click', () => {
    setSidebarOpen(false);
    guideDialog.showModal();
  });
});
$('#closeGuide').addEventListener('click', () => guideDialog.close());
$('#startButton').addEventListener('click', () => guideDialog.close());
guideDialog.addEventListener('click', (event) => {
  const rect = guideDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) guideDialog.close();
});

syncControls();
loadSample().catch((error) => showToast(error.message));
if (document.fonts) document.fonts.ready.then(() => render(false));
