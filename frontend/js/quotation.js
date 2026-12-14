const quoteState = {
  oeBuffer: null,
  oeFileName: '',
  oeEntries: [],
  templateBuffer: null,
  processedWorkbook: null,
  processed: false,
  apiOnline: false
};

const quoteProcessingOverlay = document.createElement('div');
quoteProcessingOverlay.className = 'processing-overlay';
quoteProcessingOverlay.hidden = true;
quoteProcessingOverlay.innerHTML = '<div class="processing-quote-card"><span class="spinner"></span><span id="quoteProcessingText">正在查询 OE 号…</span></div>';
document.body.appendChild(quoteProcessingOverlay);

function showQuotationPage() {
  $('#imageToolPage').hidden = true;
  $('#pdfPricePage').hidden = true;
  $('#quotationToolPage').hidden = false;
  $$('.side-nav-item').forEach((item) => {
    item.classList.toggle('active', item === $('#quotationNav'));
    item.removeAttribute('aria-current');
  });
  $('#quotationNav').setAttribute('aria-current', 'page');
  $('#breadcrumbTitle').textContent = '报价型号尺寸查询';
  setSidebarOpen(false);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$('#quotationNav').addEventListener('click', showQuotationPage);
$$('[data-sidebar-target]').forEach((button) => {
  button.addEventListener('click', () => {
    $('#quotationToolPage').hidden = true;
    $('#pdfPricePage').hidden = true;
    $('#imageToolPage').hidden = false;
    $('#breadcrumbTitle').textContent = '水印与压缩';
  });
});

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  if (value instanceof Date) return value.toLocaleDateString();
  if (Array.isArray(value)) return value.map(cellText).join('').trim();
  if (value.richText) return value.richText.map((part) => part.text || '').join('').trim();
  if (value.text !== undefined) return cellText(value.text);
  if (value.result !== undefined) return cellText(value.result);
  if (value.hyperlink) return String(value.hyperlink).trim();
  return '';
}

function normalizeHeader(value) {
  return cellText(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizePartNo(value) {
  return cellText(value).toUpperCase().replace(/\s+/g, '');
}

function findColumn(headers, aliases) {
  for (const alias of aliases) {
    const match = headers.find((header) => header.name === alias);
    if (match) return match.col;
  }
  return 0;
}

function readOeEntries(workbook) {
  for (const worksheet of workbook.worksheets) {
    for (let rowNumber = 1; rowNumber <= Math.min(worksheet.rowCount, 40); rowNumber++) {
      const headers = [];
      for (let col = 1; col <= Math.min(worksheet.columnCount, 40); col++) {
        const name = normalizeHeader(worksheet.getRow(rowNumber).getCell(col).value);
        if (name) headers.push({ name, col });
      }
      const oeColumn = findColumn(headers, ['OE', 'OENO', 'OENUMBER', 'OEM', 'OEMNO', 'OEMNUMBER', 'PARTNO', 'PARTNUMBER']);
      if (!oeColumn) continue;
      const columns = {
        oe: oeColumn,
        moq: findColumn(headers, ['MOQ', 'MINIMUMORDERQTY']),
        requiredQty: findColumn(headers, ['REQUIREDQTY', 'REQUIREQTY', 'REQUIREDQUANTITY', 'QTY']),
        price: findColumn(headers, ['FOBPRICEUSD', 'FOBPRICE', 'FOBUSD', 'PRICEUSD', 'FOB'])
      };
      return extractOeRows(worksheet, rowNumber, columns);
    }
  }

  const worksheet = workbook.worksheets.find((sheet) => sheet.rowCount > 0);
  if (!worksheet) throw new Error('表格中没有读取到 OE 号。');
  return extractOeRows(worksheet, 0, { oe: 1, moq: 0, requiredQty: 0, price: 0 });
}

function extractOeRows(worksheet, headerRow, columns) {
  const entries = [];
  const seen = new Set();
  for (let rowNumber = headerRow + 1; rowNumber <= worksheet.rowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    const oe = cellText(row.getCell(columns.oe).value);
    const key = normalizePartNo(oe);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push({
      oe,
      moq: columns.moq ? cellText(row.getCell(columns.moq).value) : '',
      requiredQty: columns.requiredQty ? cellText(row.getCell(columns.requiredQty).value) : '',
      price: columns.price ? cellText(row.getCell(columns.price).value) : '',
      result: null,
      lookupError: false,
      photoError: false
    });
  }
  if (!entries.length) throw new Error('表格中没有读取到有效的 OE 号。');
  return entries;
}

function formatWorkbookSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getApiBase() {
  return $('#apiBaseInput').value.trim().replace(/\/+$/, '');
}

function clearProcessedQuote() {
  quoteState.processedWorkbook = null;
  quoteState.processed = false;
  $('#downloadQuoteButton').disabled = true;
}

function updateQuotationActions() {
  const hasOe = quoteState.oeEntries.length > 0;
  $('#processQuoteButton').disabled = !(hasOe && quoteState.templateBuffer && quoteState.apiOnline);
  if (!hasOe) {
    $('#matchSummaryTitle').textContent = '准备开始查询';
    $('#matchSummaryText').textContent = '上传 OE 号表格并连接查询服务后，即可开始。';
  } else if (!quoteState.apiOnline) {
    $('#matchSummaryTitle').textContent = `已读取 ${quoteState.oeEntries.length} 个 OE 号`;
    $('#matchSummaryText').textContent = '请先测试并连接在线查询服务。';
  } else if (!quoteState.processed) {
    $('#matchSummaryTitle').textContent = '准备就绪';
    $('#matchSummaryText').textContent = `${quoteState.oeEntries.length} 个 OE 号，将按秦铸官网、Spareto 的顺序查询。`;
  }
}

async function loadOeFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    showToast('请选择 Excel .xlsx 文件');
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    showToast('Excel 文件不能超过 20MB');
    return;
  }
  $('#quoteFileState').textContent = '读取中';
  try {
    const buffer = await file.arrayBuffer();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    quoteState.oeBuffer = buffer;
    quoteState.oeFileName = file.name;
    quoteState.oeEntries = readOeEntries(workbook);
    clearProcessedQuote();
    $('#quoteFileName').textContent = file.name;
    $('#quoteFileMeta').textContent = `${formatWorkbookSize(file.size)} · ${quoteState.oeEntries.length} 个 OE 号`;
    $('#quoteFileState').textContent = '已读取';
    $('#quoteFileState').classList.add('ready');
    $('#quoteUploadEmpty').hidden = true;
    $('#quoteFileDetails').hidden = false;
    $('#quotationSheetName').textContent = '内置报价单模板';
    renderQuotationPreview();
    updateQuotationActions();
    showToast(`读取成功，共 ${quoteState.oeEntries.length} 个 OE 号`);
  } catch (error) {
    $('#quoteFileState').textContent = '读取失败';
    showToast(error.message || 'OE 表格读取失败，请检查文件。');
  }
}

function appendTextCell(row, value, preLine = false) {
  const cell = document.createElement('td');
  cell.textContent = value || '—';
  cell.title = value || '';
  if (preLine) cell.style.whiteSpace = 'pre-line';
  row.appendChild(cell);
}

function renderQuotationPreview() {
  const entries = quoteState.oeEntries;
  $('#quotationPlaceholder').hidden = entries.length > 0;
  $('#quotationTableWrap').hidden = !entries.length;
  $('#quotationTableFooter').hidden = !entries.length;
  if (!entries.length) {
    $('#quotationStatus').textContent = '等待上传文件';
    $('#quotationStatus').className = 'quotation-status';
    $('#quotationSheetName').textContent = '';
    return;
  }

  const tbody = $('#quotationTableBody');
  tbody.replaceChildren();
  entries.slice(0, 100).forEach((item) => {
    const result = quoteState.processed ? item.result : null;
    const row = document.createElement('tr');
    appendTextCell(row, item.oe);
    appendTextCell(row, result ? result.filterType : '');
    appendTextCell(row, result ? result.size : '', true);

    const photoCell = document.createElement('td');
    if (result && result.photo && result.photo.dataUrl && !item.photoError) {
      const image = document.createElement('img');
      image.className = 'product-thumbnail';
      image.src = result.photo.dataUrl;
      image.alt = item.oe;
      image.loading = 'lazy';
      photoCell.appendChild(image);
    } else {
      photoCell.innerHTML = '<span class="photo-empty">—</span>';
    }
    row.appendChild(photoCell);
    appendTextCell(row, item.moq);
    appendTextCell(row, item.requiredQty);
    appendTextCell(row, item.price);

    const statusCell = document.createElement('td');
    const status = document.createElement('span');
    status.className = 'row-match-status';
    if (!quoteState.processed) status.textContent = '待查询';
    else if (item.lookupError) {
      status.textContent = '查询失败';
      status.classList.add('unmatched');
    } else if (!result || !result.found) {
      status.textContent = '未找到';
      status.classList.add('unmatched');
    } else {
      status.textContent = result.sourceName;
      status.classList.add('matched');
    }
    statusCell.appendChild(status);
    row.appendChild(statusCell);
    tbody.appendChild(row);
  });

  $('#quotationRowCount').textContent = `共 ${entries.length} 行`;
  if (!quoteState.processed) {
    $('#quotationStatus').textContent = '等待查询';
    $('#quotationStatus').className = 'quotation-status';
  }
}

async function testApiConnection() {
  const button = $('#testApiButton');
  const badge = $('#apiConnectionState');
  const base = getApiBase();
  if (!base) {
    showToast('请输入查询服务地址');
    return;
  }
  button.disabled = true;
  badge.textContent = '连接中';
  badge.className = 'file-state';
  quoteState.apiOnline = false;
  updateQuotationActions();
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('连接失败');
    const health = await response.json();
    if (!health.ok) throw new Error('服务不可用');
    quoteState.apiOnline = true;
    localStorage.setItem('utilboxApiBase', base);
    badge.textContent = '已连接';
    badge.className = 'file-state online';
    showToast('查询服务连接成功');
  } catch (error) {
    badge.textContent = '连接失败';
    badge.className = 'file-state offline';
    showToast('无法连接查询服务，请检查地址和服务状态。');
  } finally {
    button.disabled = false;
    updateQuotationActions();
  }
}

$('#testApiButton').addEventListener('click', testApiConnection);
$('#apiBaseInput').addEventListener('input', () => {
  quoteState.apiOnline = false;
  $('#apiConnectionState').textContent = '未连接';
  $('#apiConnectionState').className = 'file-state';
  updateQuotationActions();
});

async function lookupOe(item) {
  const response = await fetch(`${getApiBase()}/api/lookup?oe=${encodeURIComponent(item.oe)}`, {
    signal: AbortSignal.timeout(90000)
  });
  if (!response.ok) throw new Error(`查询服务返回 ${response.status}`);
  return response.json();
}

async function lookupAllOeNumbers() {
  let nextIndex = 0;
  let completed = 0;
  const entries = quoteState.oeEntries;
  const worker = async () => {
    while (nextIndex < entries.length) {
      const item = entries[nextIndex++];
      $('#quoteProcessingText').textContent = `正在查询 ${item.oe}（${++completed}/${entries.length}）`;
      try {
        item.result = await lookupOe(item);
        item.lookupError = false;
      } catch (error) {
        item.result = null;
        item.lookupError = true;
      }
    }
  };
  await Promise.all([worker(), worker()]);
}

function dataUrlToPhoto(dataUrl) {
  const match = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) throw new Error('照片数据格式不正确');
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return { buffer: bytes.buffer, extension: match[1].toLowerCase().replace('jpg', 'jpeg') };
}

async function convertImageToPng(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('图片格式无法读取'));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('图片转换失败');
    return { buffer: await png.arrayBuffer(), extension: 'png' };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function preparePhoto(dataUrl) {
  const photo = dataUrlToPhoto(dataUrl);
  if (['png', 'jpeg', 'gif'].includes(photo.extension)) return photo;
  return convertImageToPng(new Blob([photo.buffer], { type: `image/${photo.extension}` }));
}

function findTemplateHeader(worksheet) {
  for (let rowNumber = 1; rowNumber <= Math.min(worksheet.rowCount, 40); rowNumber++) {
    const headers = [];
    for (let col = 1; col <= Math.min(worksheet.columnCount + 1, 20); col++) {
      const name = normalizeHeader(worksheet.getRow(rowNumber).getCell(col).value);
      if (name) headers.push({ name, col });
    }
    const partNo = findColumn(headers, ['PARTNO', 'PARTNUMBER', 'OE', 'OENO']);
    const size = findColumn(headers, ['SIZE', 'DIMENSION', 'DIMENSIONS']);
    const photo = findColumn(headers, ['PHOTO', 'PICTURE', 'IMAGE']);
    if (partNo && size && photo) {
      return {
        headerRow: rowNumber,
        partNo,
        size,
        photo,
        moq: findColumn(headers, ['MOQ']),
        requiredQty: findColumn(headers, ['REQUIREDQTY', 'REQUIREQTY', 'QTY']),
        price: findColumn(headers, ['FOBPRICEUSD', 'FOBPRICE', 'FOBUSD', 'PRICEUSD', 'FOB']),
        filterType: findColumn(headers, ['FILTERTYPE', 'TYPE', 'CATEGORY'])
      };
    }
  }
  throw new Error('内置报价单模板结构读取失败。');
}

function getTextDisplayWidth(value) {
  const lines = String(value || '').split('\n');
  return Math.max(...lines.map((line) => [...line].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 2 : 1), 0)), 0);
}

function fitColumnWidth(worksheet, column, values, min = 8, max = 40, padding = 3) {
  const contentWidth = Math.max(...values.map(getTextDisplayWidth), 0) + padding;
  worksheet.getColumn(column).width = Math.min(Math.max(contentWidth, min), max);
}

async function buildQuotationWorkbook() {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(quoteState.templateBuffer);
  const worksheet = workbook.worksheets[0];
  const columns = findTemplateHeader(worksheet);
  const startRow = columns.headerRow + 1;
  const typeColumn = columns.filterType || Math.max(columns.price, columns.photo) + 1;
  const typeHeader = worksheet.getRow(columns.headerRow).getCell(typeColumn);
  typeHeader.value = 'FILTER TYPE';
  typeHeader.style = { ...worksheet.getRow(columns.headerRow).getCell(columns.price).style };
  worksheet.getRow(columns.headerRow).height = 40;
  const tableBorder = {
    top: { style: 'thin', color: { argb: 'FF666666' } },
    left: { style: 'thin', color: { argb: 'FF666666' } },
    bottom: { style: 'thin', color: { argb: 'FF666666' } },
    right: { style: 'thin', color: { argb: 'FF666666' } }
  };
  for (let col = 1; col <= typeColumn; col++) worksheet.getRow(columns.headerRow).getCell(col).border = tableBorder;

  let remarkRow = startRow;
  while (remarkRow <= worksheet.rowCount && !worksheet.getRow(remarkRow).getCell(1).text.trim().toLowerCase().startsWith('remark')) remarkRow++;
  const footerStart = Math.min(remarkRow - 1, worksheet.rowCount);
  const footerRows = [];
  for (let rowNumber = footerStart; rowNumber <= worksheet.rowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    footerRows.push({
      height: row.height,
      cells: Array.from({ length: typeColumn }, (_, index) => ({
        value: row.getCell(index + 1).value,
        style: JSON.parse(JSON.stringify(row.getCell(index + 1).style))
      }))
    });
  }

  worksheet._media = worksheet._media.filter((image) => image.range.tl.nativeRow < columns.headerRow);
  const lastRow = Math.max(worksheet.rowCount, startRow + quoteState.oeEntries.length + footerRows.length - 1);
  for (let rowNumber = startRow; rowNumber <= lastRow; rowNumber++) {
    for (let col = 1; col <= typeColumn; col++) worksheet.getRow(rowNumber).getCell(col).value = null;
  }

  for (let index = 0; index < quoteState.oeEntries.length; index++) {
    const item = quoteState.oeEntries[index];
    const result = item.result;
    const rowNumber = startRow + index;
    const row = worksheet.getRow(rowNumber);
    const templateRow = worksheet.getRow(startRow);
    row.height = 40;
    for (let col = 1; col <= typeColumn; col++) {
      if (!row.getCell(col).style || !Object.keys(row.getCell(col).style).length) {
        row.getCell(col).style = { ...templateRow.getCell(Math.min(col, columns.price)).style };
      }
      row.getCell(col).border = tableBorder;
    }
    row.getCell(1).value = index + 1;
    row.getCell(columns.partNo).value = item.oe;
    row.getCell(columns.partNo).alignment = { ...row.getCell(columns.partNo).alignment, wrapText: false, vertical: 'middle' };
    row.getCell(columns.size).value = result && result.found ? result.size : null;
    row.getCell(columns.size).alignment = { ...row.getCell(columns.size).alignment, wrapText: true, vertical: 'middle' };
    row.getCell(columns.photo).value = null;
    if (columns.moq) row.getCell(columns.moq).value = item.moq || null;
    if (columns.requiredQty) row.getCell(columns.requiredQty).value = item.requiredQty || null;
    if (columns.price) row.getCell(columns.price).value = item.price || null;
    row.getCell(typeColumn).value = result && result.found ? result.filterType : null;
    row.getCell(typeColumn).alignment = { wrapText: true, vertical: 'middle' };

    if (result && result.found && result.photo && result.photo.dataUrl) {
      try {
        const photo = await preparePhoto(result.photo.dataUrl);
        const imageId = workbook.addImage({ buffer: photo.buffer, extension: photo.extension });
        worksheet.addImage(imageId, {
          tl: { col: columns.photo - 1 + 0.12, row: rowNumber - 1 + 0.1 },
          ext: { width: 62, height: 42 },
          editAs: 'oneCell'
        });
      } catch (error) {
        item.photoError = true;
      }
    }
  }

  footerRows.forEach((footerRow, offset) => {
    const row = worksheet.getRow(startRow + quoteState.oeEntries.length + offset);
    row.height = footerRow.height;
    footerRow.cells.forEach((cell, index) => {
      row.getCell(index + 1).value = cell.value;
      row.getCell(index + 1).style = cell.style;
    });
  });

  const headerRow = worksheet.getRow(columns.headerRow);
  fitColumnWidth(worksheet, 1, ['NO', ...quoteState.oeEntries.map((_, index) => index + 1)], 6, 9);
  fitColumnWidth(worksheet, columns.partNo, [headerRow.getCell(columns.partNo).text, ...quoteState.oeEntries.map((item) => item.oe)], 14, 36);
  fitColumnWidth(worksheet, columns.size, [headerRow.getCell(columns.size).text, ...quoteState.oeEntries.map((item) => item.result && item.result.found ? item.result.size : '')], 14, 46);
  worksheet.getColumn(columns.photo).width = 13;
  if (columns.moq) fitColumnWidth(worksheet, columns.moq, [headerRow.getCell(columns.moq).text, ...quoteState.oeEntries.map((item) => item.moq)], 10, 16);
  if (columns.requiredQty) fitColumnWidth(worksheet, columns.requiredQty, [headerRow.getCell(columns.requiredQty).text, ...quoteState.oeEntries.map((item) => item.requiredQty)], 15, 20);
  if (columns.price) fitColumnWidth(worksheet, columns.price, [headerRow.getCell(columns.price).text, ...quoteState.oeEntries.map((item) => item.price)], 15, 20);
  fitColumnWidth(worksheet, typeColumn, ['FILTER TYPE', ...quoteState.oeEntries.map((item) => item.result && item.result.found ? item.result.filterType : '')], 16, 26);
  return workbook;
}

async function processQuotation() {
  if (!quoteState.oeEntries.length || !quoteState.templateBuffer || !quoteState.apiOnline) return;
  $('#processQuoteButton').disabled = true;
  quoteProcessingOverlay.hidden = false;
  try {
    await lookupAllOeNumbers();
    quoteState.processedWorkbook = await buildQuotationWorkbook();
    quoteState.processed = true;
    renderQuotationPreview();
    updateQuoteMatchSummary();
    $('#downloadQuoteButton').disabled = false;
    const matched = quoteState.oeEntries.filter((item) => item.result && item.result.found).length;
    showToast(`查询完成：${matched} / ${quoteState.oeEntries.length} 个型号`);
  } catch (error) {
    showToast(error.message || '报价单处理失败，请重试。');
  } finally {
    quoteProcessingOverlay.hidden = true;
    $('#processQuoteButton').disabled = false;
  }
}

function updateQuoteMatchSummary() {
  const matched = quoteState.oeEntries.filter((item) => item.result && item.result.found).length;
  const failed = quoteState.oeEntries.filter((item) => item.lookupError).length;
  const unmatched = quoteState.oeEntries.length - matched - failed;
  $('#matchSummaryTitle').textContent = `已查询到 ${matched} / ${quoteState.oeEntries.length} 个型号`;
  $('#matchSummaryText').textContent = `${unmatched} 个未找到，${failed} 个查询失败；空白内容可在 Excel 中继续编辑。`;
  $('#quotationStatus').textContent = matched === quoteState.oeEntries.length ? '查询完成' : '部分匹配';
  $('#quotationStatus').className = `quotation-status ${matched === quoteState.oeEntries.length ? 'success' : 'warning'}`;
}

function downloadWorkbookBlob(buffer, fileName) {
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

$('#processQuoteButton').addEventListener('click', processQuotation);
$('#downloadQuoteButton').addEventListener('click', async () => {
  if (!quoteState.processedWorkbook) return;
  const button = $('#downloadQuoteButton');
  button.disabled = true;
  try {
    const buffer = await quoteState.processedWorkbook.xlsx.writeBuffer();
    downloadWorkbookBlob(buffer, 'OE报价单_已完善.xlsx');
    showToast('完整报价单已开始下载');
  } catch (error) {
    showToast('报价单导出失败，请重试。');
  } finally {
    button.disabled = false;
  }
});

const quoteDropZone = $('#quoteDropZone');
const quoteFileInput = $('#quoteFileInput');
quoteDropZone.addEventListener('click', (event) => {
  if (!event.target.closest('.file-remove')) quoteFileInput.click();
});
quoteFileInput.addEventListener('change', () => {
  loadOeFile(quoteFileInput.files[0]);
  quoteFileInput.value = '';
});
quoteDropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  quoteDropZone.classList.add('dragging');
});
quoteDropZone.addEventListener('dragleave', () => quoteDropZone.classList.remove('dragging'));
quoteDropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  quoteDropZone.classList.remove('dragging');
  loadOeFile(event.dataTransfer.files[0]);
});

$('#quoteRemove').addEventListener('click', (event) => {
  event.stopPropagation();
  quoteState.oeBuffer = null;
  quoteState.oeFileName = '';
  quoteState.oeEntries = [];
  clearProcessedQuote();
  $('#quoteUploadEmpty').hidden = false;
  $('#quoteFileDetails').hidden = true;
  $('#quoteFileState').textContent = '待上传';
  $('#quoteFileState').classList.remove('ready');
  renderQuotationPreview();
  updateQuotationActions();
});

const savedApiBase = localStorage.getItem('utilboxApiBase');
if (savedApiBase) {
  $('#apiBaseInput').value = savedApiBase;
} else {
  $('#apiBaseInput').value = window.location.protocol === 'file:'
    ? 'http://localhost:3000'
    : window.location.origin;
}

fetch('assets/quotation-template.xlsx')
  .then((response) => {
    if (!response.ok) throw new Error('模板加载失败');
    return response.arrayBuffer();
  })
  .then((buffer) => {
    quoteState.templateBuffer = buffer;
    updateQuotationActions();
  })
  .catch((error) => showToast(error.message));

updateQuotationActions();
