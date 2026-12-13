const quoteState = {
  quoteBuffer: null,
  quoteFileName: '',
  productFileName: '',
  rows: [],
  products: new Map(),
  processedWorkbook: null,
  processed: false,
  objectUrls: [],
  quoteObjectUrls: [],
  photoCache: new Map()
};

const quoteProcessingOverlay = document.createElement('div');
quoteProcessingOverlay.className = 'processing-overlay';
quoteProcessingOverlay.hidden = true;
quoteProcessingOverlay.innerHTML = '<div class="processing-quote-card"><span class="spinner"></span><span>正在匹配型号并嵌入产品照片…</span></div>';
document.body.appendChild(quoteProcessingOverlay);

function showQuotationPage() {
  $('#imageToolPage').hidden = true;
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

function findWorkbookTable(workbook) {
  for (const worksheet of workbook.worksheets) {
    const lastRow = Math.min(worksheet.rowCount, 60);
    const lastColumn = Math.min(worksheet.columnCount, 60);
    for (let rowNumber = 1; rowNumber <= lastRow; rowNumber++) {
      const row = worksheet.getRow(rowNumber);
      const headers = [];
      for (let col = 1; col <= lastColumn; col++) {
        const name = normalizeHeader(row.getCell(col).value);
        if (name) headers.push({ name, col });
      }
      const partNo = findColumn(headers, ['PARTNO', 'PARTNUMBER', 'PARTNUM', 'PARTCODE']);
      const size = findColumn(headers, ['SIZE', 'DIMENSION', 'DIMENSIONS']);
      const photo = findColumn(headers, ['PHOTO', 'PICTURE', 'IMAGE', 'IMG']);
      if (partNo && size && photo) {
        return {
          workbook,
          worksheet,
          headerRow: rowNumber,
          columns: {
            partNo,
            size,
            photo,
            moq: findColumn(headers, ['MOQ', 'MINIMUMORDERQTY']),
            requiredQty: findColumn(headers, ['REQUIREDQTY', 'REQUIREQTY', 'REQUIREDQUANTITY', 'QTY']),
            price: findColumn(headers, ['FOBPRICEUSD', 'FOBPRICE', 'FOBUSD', 'PRICEUSD', 'FOB'])
          }
        };
      }
    }
  }
  throw new Error('未找到表头，请确认表格包含 PART NO、SIZE 和 PHOTO 列。');
}

function readQuotationRows(table) {
  const { workbook, worksheet, headerRow, columns } = table;
  const existingPhotos = new Map();
  worksheet.getImages().forEach((image) => {
    const anchor = image.range && image.range.tl;
    if (!anchor || anchor.nativeCol + 1 !== columns.photo) return;
    const photo = createEmbeddedPhoto(workbook, image.imageId, 'quote');
    if (photo) existingPhotos.set(anchor.nativeRow + 1, photo);
  });
  const rows = [];
  for (let rowNumber = headerRow + 1; rowNumber <= worksheet.rowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    const partNo = cellText(row.getCell(columns.partNo).value);
    if (!partNo) continue;
    rows.push({
      rowNumber,
      partNo,
      size: cellText(row.getCell(columns.size).value),
      moq: columns.moq ? cellText(row.getCell(columns.moq).value) : '',
      requiredQty: columns.requiredQty ? cellText(row.getCell(columns.requiredQty).value) : '',
      price: columns.price ? cellText(row.getCell(columns.price).value) : '',
      existingPhoto: existingPhotos.get(rowNumber) || null,
      product: null,
      photoError: false
    });
  }
  if (!rows.length) throw new Error('报价单中没有读取到 PART NO 数据。');
  return rows;
}

function createEmbeddedPhoto(workbook, imageId, owner = 'product') {
  const media = workbook.media[Number(imageId)] || workbook.media.find((item) => String(item.imageId) === String(imageId));
  if (!media || !media.buffer) return null;
  const extension = (media.extension || 'png').toLowerCase();
  const mime = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`;
  const blob = new Blob([media.buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const urls = owner === 'quote' ? quoteState.quoteObjectUrls : quoteState.objectUrls;
  urls.push(url);
  return { kind: 'embedded', buffer: media.buffer, extension, url };
}

function readProducts(workbook, table) {
  const { worksheet, headerRow, columns } = table;
  const embeddedPhotos = new Map();
  worksheet.getImages().forEach((image) => {
    const anchor = image.range && image.range.tl;
    if (!anchor) return;
    const rowNumber = anchor.nativeRow + 1;
    const colNumber = anchor.nativeCol + 1;
    if (colNumber === columns.photo) {
      const photo = createEmbeddedPhoto(workbook, image.imageId);
      if (photo) embeddedPhotos.set(rowNumber, photo);
    }
  });

  const products = new Map();
  for (let rowNumber = headerRow + 1; rowNumber <= worksheet.rowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    const partNo = cellText(row.getCell(columns.partNo).value);
    const key = normalizePartNo(partNo);
    if (!key) continue;
    const size = cellText(row.getCell(columns.size).value);
    const cell = row.getCell(columns.photo);
    const rawPhoto = cell.value && cell.value.hyperlink ? cell.value.hyperlink : cellText(cell.value);
    const embedded = embeddedPhotos.get(rowNumber);
    const photo = embedded || (rawPhoto ? { kind: 'url', url: rawPhoto } : null);
    const existing = products.get(key);
    if (existing) {
      if (size) existing.size = size;
      if (photo) existing.photo = photo;
    } else {
      products.set(key, { partNo, size, photo });
    }
  }
  if (!products.size) throw new Error('产品资料表中没有读取到有效的产品型号。');
  return products;
}

function formatWorkbookSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function validateWorkbookFile(file) {
  if (!file) return false;
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    showToast('请选择 Excel .xlsx 文件');
    return false;
  }
  if (file.size > 20 * 1024 * 1024) {
    showToast('Excel 文件不能超过 20MB');
    return false;
  }
  return true;
}

function clearProcessedQuote() {
  quoteState.processedWorkbook = null;
  quoteState.processed = false;
  quoteState.photoCache.clear();
  $('#downloadQuoteButton').disabled = true;
}

function updateQuotationActions() {
  const hasQuote = Boolean(quoteState.quoteBuffer);
  const hasProducts = quoteState.products.size > 0;
  $('#processQuoteButton').disabled = !(hasQuote && hasProducts);
  if (!hasQuote) {
    $('#matchSummaryTitle').textContent = '准备开始查询';
    $('#matchSummaryText').textContent = '两个文件上传完成后，即可自动匹配。';
  } else if (!hasProducts) {
    $('#matchSummaryTitle').textContent = `已读取 ${quoteState.rows.length} 个报价型号`;
    $('#matchSummaryText').textContent = '继续上传产品资料表，即可开始匹配。';
  } else if (!quoteState.processed) {
    $('#matchSummaryTitle').textContent = '文件已就绪';
    $('#matchSummaryText').textContent = `${quoteState.rows.length} 个报价型号，${quoteState.products.size} 条产品资料等待匹配。`;
  }
}

function resetPreview() {
  quoteState.rows = [];
  clearProcessedQuote();
  $('#quotationPlaceholder').hidden = false;
  $('#quotationTableWrap').hidden = true;
  $('#quotationTableFooter').hidden = true;
  $('#quotationStatus').textContent = '等待上传文件';
  $('#quotationStatus').className = 'quotation-status';
  $('#quotationSheetName').textContent = '';
  updateQuotationActions();
}

async function loadQuoteFile(file) {
  if (!validateWorkbookFile(file)) return;
  $('#quoteFileState').textContent = '读取中';
  try {
    const buffer = await file.arrayBuffer();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const table = findWorkbookTable(workbook);
    releaseQuoteUrls();
    quoteState.quoteBuffer = buffer;
    quoteState.quoteFileName = file.name;
    quoteState.rows = readQuotationRows(table);
    clearProcessedQuote();
    $('#quoteFileName').textContent = file.name;
    $('#quoteFileMeta').textContent = `${formatWorkbookSize(file.size)} · ${quoteState.rows.length} 个型号 · 工作表 ${table.worksheet.name}`;
    $('#quoteFileState').textContent = '已读取';
    $('#quoteFileState').classList.add('ready');
    $('#quoteUploadEmpty').hidden = true;
    $('#quoteFileDetails').hidden = false;
    $('#quotationSheetName').textContent = table.worksheet.name;
    renderQuotationPreview();
    updateQuotationActions();
    showToast(`报价单读取成功，共 ${quoteState.rows.length} 个型号`);
  } catch (error) {
    $('#quoteFileState').textContent = '读取失败';
    showToast(error.message || '报价单读取失败，请检查文件。');
  }
}

function releaseProductUrls() {
  quoteState.objectUrls.forEach((url) => URL.revokeObjectURL(url));
  quoteState.objectUrls = [];
}

function releaseQuoteUrls() {
  quoteState.quoteObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  quoteState.quoteObjectUrls = [];
}

async function loadProductFile(file) {
  if (!validateWorkbookFile(file)) return;
  $('#productFileState').textContent = '读取中';
  try {
    const buffer = await file.arrayBuffer();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const table = findWorkbookTable(workbook);
    releaseProductUrls();
    quoteState.products = readProducts(workbook, table);
    quoteState.productFileName = file.name;
    clearProcessedQuote();
    const photoCount = [...quoteState.products.values()].filter((product) => product.photo).length;
    $('#productFileName').textContent = file.name;
    $('#productFileMeta').textContent = `${formatWorkbookSize(file.size)} · ${quoteState.products.size} 条资料 · ${photoCount} 张照片`;
    $('#productFileState').textContent = '已读取';
    $('#productFileState').classList.add('ready');
    $('#productUploadEmpty').hidden = true;
    $('#productFileDetails').hidden = false;
    renderQuotationPreview();
    updateQuotationActions();
    showToast(`产品资料读取成功，共 ${quoteState.products.size} 条`);
  } catch (error) {
    $('#productFileState').textContent = '读取失败';
    showToast(error.message || '产品资料表读取失败，请检查文件。');
  }
}

function appendTextCell(row, value) {
  const cell = document.createElement('td');
  cell.textContent = value || '—';
  cell.title = value || '';
  row.appendChild(cell);
}

function renderQuotationPreview() {
  if (!quoteState.rows.length) {
    resetPreview();
    return;
  }
  const tbody = $('#quotationTableBody');
  tbody.replaceChildren();
  quoteState.rows.slice(0, 100).forEach((item) => {
    const row = document.createElement('tr');
    const product = quoteState.processed ? item.product : null;
    const photo = product && product.photo ? product.photo : item.existingPhoto;
    appendTextCell(row, item.partNo);
    appendTextCell(row, product ? product.size : item.size);

    const photoCell = document.createElement('td');
    if (photo && photo.url) {
      const image = document.createElement('img');
      image.className = 'product-thumbnail';
      image.src = photo.url;
      image.alt = item.partNo;
      image.loading = 'lazy';
      image.onerror = () => {
        image.replaceWith(Object.assign(document.createElement('span'), { className: 'photo-empty', textContent: '照片无法显示' }));
      };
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
    else if (!product) {
      status.textContent = '未找到';
      status.classList.add('unmatched');
    } else if ((!product.photo && !item.existingPhoto) || item.photoError) {
      status.textContent = item.photoError ? '照片失败' : '缺少照片';
      status.classList.add('no-photo');
    } else {
      status.textContent = '已匹配';
      status.classList.add('matched');
    }
    statusCell.appendChild(status);
    row.appendChild(statusCell);
    tbody.appendChild(row);
  });

  $('#quotationPlaceholder').hidden = true;
  $('#quotationTableWrap').hidden = false;
  $('#quotationTableFooter').hidden = false;
  $('#quotationRowCount').textContent = `共 ${quoteState.rows.length} 行`;
  if (!quoteState.processed) {
    $('#quotationStatus').textContent = '等待查询';
    $('#quotationStatus').className = 'quotation-status';
  }
}

function dataUrlToPhoto(dataUrl) {
  const match = dataUrl.match(/^data:image\/(png|jpe?g|gif|webp|bmp);base64,(.+)$/i);
  if (!match) return null;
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

async function resolveProductPhoto(photo) {
  if (photo.kind === 'embedded') {
    if (['png', 'jpeg', 'jpg', 'gif'].includes(photo.extension)) {
      return { buffer: photo.buffer, extension: photo.extension.replace('jpg', 'jpeg') };
    }
    return convertImageToPng(new Blob([photo.buffer], { type: `image/${photo.extension}` }));
  }
  if (quoteState.photoCache.has(photo.url)) return quoteState.photoCache.get(photo.url);
  const promise = (async () => {
    const dataPhoto = dataUrlToPhoto(photo.url);
    if (dataPhoto) return dataPhoto;
    const response = await fetch(photo.url);
    if (!response.ok) throw new Error(`照片下载失败 (${response.status})`);
    const blob = await response.blob();
    const mime = response.headers.get('content-type') || blob.type;
    if (['image/png', 'image/jpeg', 'image/gif'].includes(mime)) {
      return { buffer: await blob.arrayBuffer(), extension: mime === 'image/jpeg' ? 'jpeg' : mime.split('/')[1] };
    }
    return convertImageToPng(blob);
  })();
  quoteState.photoCache.set(photo.url, promise);
  try {
    return await promise;
  } catch (error) {
    quoteState.photoCache.delete(photo.url);
    throw error;
  }
}

async function processQuotation() {
  if (!quoteState.quoteBuffer || !quoteState.products.size) return;
  $('#processQuoteButton').disabled = true;
  quoteProcessingOverlay.hidden = false;
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(quoteState.quoteBuffer);
    const table = findWorkbookTable(workbook);
    releaseQuoteUrls();
    const rows = readQuotationRows(table);
    const { worksheet, columns } = table;

    for (const item of rows) {
      const product = quoteState.products.get(normalizePartNo(item.partNo)) || null;
      item.product = product;
      if (!product) continue;
      if (product.size) worksheet.getRow(item.rowNumber).getCell(columns.size).value = product.size;
      if (!product.photo || item.existingPhoto) continue;
      try {
        const photo = await resolveProductPhoto(product.photo);
        const imageId = workbook.addImage({ buffer: photo.buffer, extension: photo.extension });
        const row = worksheet.getRow(item.rowNumber);
        row.height = Math.max(row.height || 15, 68);
        const photoColumn = worksheet.getColumn(columns.photo);
        photoColumn.width = Math.max(photoColumn.width || 0, 15);
        row.getCell(columns.photo).value = '';
        worksheet.addImage(imageId, {
          tl: { col: columns.photo - 1 + 0.12, row: item.rowNumber - 1 + 0.1 },
          ext: { width: 82, height: 58 },
          editAs: 'oneCell'
        });
      } catch (error) {
        item.photoError = true;
      }
    }

    quoteState.rows = rows;
    quoteState.processedWorkbook = workbook;
    quoteState.processed = true;
    renderQuotationPreview();
    updateQuoteMatchSummary();
    $('#downloadQuoteButton').disabled = false;
    const matched = rows.filter((row) => row.product).length;
    showToast(`匹配完成：${matched} / ${rows.length} 个型号`);
  } catch (error) {
    showToast(error.message || '表格处理失败，请检查文件后重试。');
  } finally {
    quoteProcessingOverlay.hidden = true;
    $('#processQuoteButton').disabled = false;
  }
}

function updateQuoteMatchSummary() {
  const matched = quoteState.rows.filter((row) => row.product).length;
  const photos = quoteState.rows.filter((row) => row.product && (row.existingPhoto || (row.product.photo && !row.photoError))).length;
  const unmatched = quoteState.rows.length - matched;
  $('#matchSummaryTitle').textContent = `已匹配 ${matched} / ${quoteState.rows.length} 个型号`;
  $('#matchSummaryText').textContent = `已准备 ${photos} 张照片${unmatched ? `，${unmatched} 个未匹配型号保留原内容` : '，可以下载完整报价单'}。`;
  $('#quotationStatus').textContent = unmatched ? '部分匹配' : '匹配完成';
  $('#quotationStatus').className = `quotation-status ${unmatched ? 'warning' : 'success'}`;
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
    const baseName = quoteState.quoteFileName.replace(/\.xlsx$/i, '');
    downloadWorkbookBlob(buffer, `${baseName}_已完善.xlsx`);
    showToast('完整报价单已开始下载');
  } catch (error) {
    showToast('报价单导出失败，请重试。');
  } finally {
    button.disabled = false;
  }
});

$('#downloadProductTemplate').addEventListener('click', async (event) => {
  event.stopPropagation();
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('产品资料');
  worksheet.columns = [
    { header: 'PART NO', key: 'partNo', width: 24 },
    { header: 'SIZE', key: 'size', width: 28 },
    { header: 'PHOTO', key: 'photo', width: 18 }
  ];
  worksheet.addRow({ partNo: 'FILTER-001', size: 'Φ93 × 175 mm', photo: '在此单元格嵌入照片' });
  worksheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14936C' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  worksheet.getRow(1).height = 24;
  worksheet.getRow(2).height = 68;
  const notes = workbook.addWorksheet('使用说明');
  notes.getCell('A1').value = '每一行填写一个产品型号，PHOTO 列可直接插入图片，也可填写可公开访问的图片链接。';
  notes.getCell('A2').value = '示例行可删除。产品照片建议插入到 PHOTO 列对应单元格中。';
  notes.getColumn(1).width = 90;
  const buffer = await workbook.xlsx.writeBuffer();
  downloadWorkbookBlob(buffer, '产品资料模板.xlsx');
});

function setupWorkbookUpload(type) {
  const isQuote = type === 'quote';
  const zone = $(isQuote ? '#quoteDropZone' : '#productDropZone');
  const input = $(isQuote ? '#quoteFileInput' : '#productFileInput');
  const loadFile = isQuote ? loadQuoteFile : loadProductFile;
  zone.addEventListener('click', (event) => {
    if (event.target.closest('.file-remove') || event.target.closest('.template-download')) return;
    input.click();
  });
  input.addEventListener('change', () => {
    loadFile(input.files[0]);
    input.value = '';
  });
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('dragging');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragging'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('dragging');
    loadFile(event.dataTransfer.files[0]);
  });
}

setupWorkbookUpload('quote');
setupWorkbookUpload('product');

$('#quoteRemove').addEventListener('click', (event) => {
  event.stopPropagation();
  quoteState.quoteBuffer = null;
  quoteState.quoteFileName = '';
  releaseQuoteUrls();
  $('#quoteUploadEmpty').hidden = false;
  $('#quoteFileDetails').hidden = true;
  $('#quoteFileState').textContent = '待上传';
  $('#quoteFileState').classList.remove('ready');
  resetPreview();
});

$('#productRemove').addEventListener('click', (event) => {
  event.stopPropagation();
  quoteState.products = new Map();
  quoteState.productFileName = '';
  releaseProductUrls();
  clearProcessedQuote();
  $('#productUploadEmpty').hidden = false;
  $('#productFileDetails').hidden = true;
  $('#productFileState').textContent = '待上传';
  $('#productFileState').classList.remove('ready');
  renderQuotationPreview();
  updateQuotationActions();
});
