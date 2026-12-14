import * as pdfjsLib from '../vendor/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;

const pdfState = {
  fileName: '',
  rows: [],
  totalUsd: 0,
  parsed: false
};

const pdfColumns = ['Item', 'Our Ref.', 'HS Code', 'Picture', 'Description', 'O.E. Ref.', 'Quantity', 'Unit price (USD)', 'Amount (USD)', 'Del. week'];

function showPdfPricePage() {
  $('#imageToolPage').hidden = true;
  $('#quotationToolPage').hidden = true;
  $('#pdfPricePage').hidden = false;
  $$('.side-nav-item').forEach((item) => {
    item.classList.toggle('active', item === $('#pdfPriceNav'));
    item.removeAttribute('aria-current');
  });
  $('#pdfPriceNav').setAttribute('aria-current', 'page');
  $('#breadcrumbTitle').textContent = 'PDF价格核验';
  setSidebarOpen(false);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$('#pdfPriceNav').addEventListener('click', showPdfPricePage);

function parseNumber(value) {
  const number = Number(String(value || '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(number) ? number : 0;
}

function bucketText(items = []) {
  return items.sort((a, b) => b.y - a.y || a.x - b.x).map((item) => item.text).join(' ').trim();
}

function getPdfColumn(x) {
  if (x < 50) return 'item';
  if (x < 115) return 'ourRef';
  if (x < 150) return 'picture';
  if (x < 335) return 'description';
  if (x < 390) return 'quantity';
  if (x < 445) return 'unitPrice';
  if (x < 505) return 'amount';
  return 'delivery';
}

async function extractPdfRows(pdf) {
  const rows = [];
  let totalUsd = 0;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items = content.items.filter((item) => item.str.trim()).map((item) => ({
      text: item.str.trim(),
      x: item.transform[4],
      y: Math.round(item.transform[5])
    }));
    const lines = new Map();
    items.forEach((item) => {
      if (!lines.has(item.y)) lines.set(item.y, []);
      lines.get(item.y).push(item);
    });
    const sortedLines = [...lines.entries()].map(([y, lineItems]) => ({ y, items: lineItems.sort((a, b) => a.x - b.x) })).sort((a, b) => b.y - a.y);
    const header = sortedLines.find((line) => {
      const text = line.items.map((item) => item.text).join(' ');
      return text.includes('Our Ref.') && text.includes('Unit price') && text.includes('Quantity');
    });
    if (!header) continue;
    const totalLine = sortedLines.find((line) => line.y < header.y && line.items.some((item) => item.text.includes('Total Amount')));
    if (totalLine) {
      const text = totalLine.items.map((item) => item.text).join(' ');
      const match = text.match(/USD\s*([\d,]+(?:\.\d+)?)/i);
      if (match) totalUsd = parseNumber(match[1]);
    }
    const starts = sortedLines.filter((line) => line.y < header.y && line.items.some((item) => item.x < 50 && /^\d+\.$/.test(item.text)));
    starts.forEach((start, index) => {
      const nextY = starts[index + 1] ? starts[index + 1].y : totalLine ? totalLine.y : start.y - 55;
      const buckets = {};
      items.filter((item) => item.y <= start.y && item.y > nextY).forEach((item) => {
        const column = getPdfColumn(item.x);
        (buckets[column] ||= []).push(item);
      });
      const descriptionItems = (buckets.description || []).sort((a, b) => b.y - a.y || a.x - b.x);
      const description = descriptionItems.length ? descriptionItems[0].text : '';
      const oeRef = descriptionItems.slice(1).map((item) => item.text).join(' ');
      const hsItem = Object.values(buckets).flat().find((item) => /HS code/i.test(item.text));
      const hsMatch = hsItem ? hsItem.text.match(/HS code:\s*(\d+)/i) : null;
      const ourRefItems = (buckets.ourRef || []).filter((item) => !/HS code/i.test(item.text));
      rows.push({
        page: pageNumber,
        y: start.y,
        nextY,
        item: Number(bucketText(buckets.item).replace('.', '')),
        ourRef: bucketText(ourRefItems),
        hsCode: hsMatch && hsMatch[1] ? hsMatch[1] : '',
        description,
        oeRef,
        quantity: parseNumber(bucketText(buckets.quantity)),
        unitPrice: parseNumber(bucketText(buckets.unitPrice)),
        amount: parseNumber(bucketText(buckets.amount)),
        delivery: bucketText(buckets.delivery),
        photo: null
      });
    });
  }
  if (!rows.length) throw new Error('未识别到订单产品表格，请确认 PDF 包含可读取的文本。');
  if (!totalUsd) totalUsd = rows.reduce((sum, row) => sum + row.amount, 0);
  return { rows, totalUsd };
}

function pdfImageToDataUrl(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (image.bitmap) {
    context.drawImage(image.bitmap, 0, 0);
    return canvas.toDataURL('image/png');
  }
  const imageData = context.createImageData(image.width, image.height);
  const channels = image.kind === 1 ? 1 : image.kind === 2 ? 3 : 4;
  for (let pixel = 0; pixel < image.width * image.height; pixel++) {
    const source = pixel * channels;
    const target = pixel * 4;
    if (channels === 1) {
      imageData.data[target] = image.data[source];
      imageData.data[target + 1] = image.data[source];
      imageData.data[target + 2] = image.data[source];
    } else {
      imageData.data[target] = image.data[source];
      imageData.data[target + 1] = image.data[source + 1];
      imageData.data[target + 2] = image.data[source + 2];
    }
    imageData.data[target + 3] = channels === 4 ? image.data[source + 3] : 255;
  }
  context.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/png');
}

async function extractPdfPhotos(pdf, rows) {
  const pages = new Set(rows.map((row) => row.page));
  for (const pageNumber of pages) {
    const page = await pdf.getPage(pageNumber);
    const operatorList = await page.getOperatorList();
    const imageIds = [];
    operatorList.fnArray.forEach((operation, index) => {
      if (operation === pdfjsLib.OPS.paintImageXObject) imageIds.push(operatorList.argsArray[index][0]);
    });
    const pageRows = rows.filter((row) => row.page === pageNumber).sort((a, b) => b.y - a.y);
    const productImageIds = imageIds.slice(1);
    for (let index = 0; index < Math.min(pageRows.length, productImageIds.length); index++) {
      const image = await new Promise((resolve) => page.objs.get(productImageIds[index], resolve));
      pageRows[index].photo = pdfImageToDataUrl(image);
    }
  }
}

function formatUsd(value) {
  return value ? `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
}

function renderPdfPreview() {
  const rows = pdfState.rows;
  $('#pdfUploadEmpty').hidden = true;
  $('#pdfFileDetails').hidden = false;
  $('#pdfFileName').textContent = pdfState.fileName;
  $('#pdfFileMeta').textContent = `${rows.length} 条产品 · ${pdfColumns.length} 个字段`;
  $('#pdfTotalAmount').textContent = formatUsd(pdfState.totalUsd);
  $('#pdfProductCount').textContent = `共 ${rows.length} 条产品记录`;
  $('#pdfParseStatus').textContent = '解析成功';
  $('#pdfParseStatus').className = 'success';
  $('#pdfTableStatus').textContent = '解析完成';
  $('#pdfTableStatus').className = 'quotation-status success';
  $('#pdfTablePlaceholder').hidden = true;
  $('#pdfTableWrap').hidden = false;
  $('#pdfColumnList').replaceChildren();
  pdfColumns.forEach((column) => {
    const chip = document.createElement('span');
    chip.className = 'pdf-column-chip';
    chip.textContent = column;
    $('#pdfColumnList').appendChild(chip);
  });

  const tbody = $('#pdfTableBody');
  tbody.replaceChildren();
  rows.forEach((item) => {
    const row = document.createElement('tr');
    const values = [item.item, item.ourRef, item.hsCode];
    values.forEach((value) => {
      const cell = document.createElement('td');
      cell.textContent = value || '—';
      row.appendChild(cell);
    });
    const photoCell = document.createElement('td');
    if (item.photo) {
      const image = document.createElement('img');
      image.className = 'pdf-row-photo';
      image.src = item.photo;
      image.alt = item.ourRef;
      photoCell.appendChild(image);
    } else photoCell.textContent = '—';
    row.appendChild(photoCell);
    [item.description, item.oeRef, item.quantity, item.unitPrice.toFixed(2), item.amount.toFixed(2)].forEach((value) => {
      const cell = document.createElement('td');
      cell.textContent = value || '—';
      cell.title = String(value);
      row.appendChild(cell);
    });
    tbody.appendChild(row);
  });
  $('#openExchangeButton').disabled = false;
  $('#pdfActionTitle').textContent = `已识别 ${rows.length} 条产品，可以开始价格核验`;
  $('#pdfActionText').textContent = '点击价格核验，输入汇率后新增人民币单价列。';
  updateExchangeExample();
}

async function loadPdfFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('请选择 PDF 文件');
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    showToast('PDF 文件不能超过 20MB');
    return;
  }
  $('#pdfParseStatus').textContent = '解析中';
  $('#openExchangeButton').disabled = true;
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const result = await extractPdfRows(pdf);
    pdfState.fileName = file.name;
    pdfState.rows = result.rows;
    pdfState.totalUsd = result.totalUsd;
    pdfState.parsed = true;
    await extractPdfPhotos(pdf, pdfState.rows);
    renderPdfPreview();
    showToast(`PDF 解析成功，共 ${result.rows.length} 条产品`);
  } catch (error) {
    $('#pdfParseStatus').textContent = error.message || '解析失败';
    showToast(error.message || 'PDF 解析失败，请检查文件。');
  }
}

const pdfDropZone = $('#pdfDropZone');
const pdfFileInput = $('#pdfFileInput');
pdfDropZone.addEventListener('click', (event) => {
  if (!event.target.closest('.file-remove')) pdfFileInput.click();
});
pdfFileInput.addEventListener('change', () => {
  loadPdfFile(pdfFileInput.files[0]);
  pdfFileInput.value = '';
});
pdfDropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  pdfDropZone.classList.add('dragging');
});
pdfDropZone.addEventListener('dragleave', () => pdfDropZone.classList.remove('dragging'));
pdfDropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  pdfDropZone.classList.remove('dragging');
  loadPdfFile(event.dataTransfer.files[0]);
});

$('#pdfRemove').addEventListener('click', (event) => {
  event.stopPropagation();
  pdfState.fileName = '';
  pdfState.rows = [];
  pdfState.totalUsd = 0;
  pdfState.parsed = false;
  $('#pdfUploadEmpty').hidden = false;
  $('#pdfFileDetails').hidden = true;
  $('#pdfTotalAmount').textContent = '—';
  $('#pdfProductCount').textContent = '等待上传文件';
  $('#pdfParseStatus').textContent = '等待解析';
  $('#pdfParseStatus').className = '';
  $('#pdfColumnList').innerHTML = '<span class="pdf-column-placeholder">上传 PDF 后展示表格字段</span>';
  $('#pdfTableWrap').hidden = true;
  $('#pdfTablePlaceholder').hidden = false;
  $('#pdfTableStatus').textContent = '等待文件';
  $('#pdfTableStatus').className = 'quotation-status';
  $('#openExchangeButton').disabled = true;
});

const exchangeDialog = $('#exchangeDialog');
$('#openExchangeButton').addEventListener('click', () => {
  updateExchangeExample();
  exchangeDialog.showModal();
  $('#exchangeRate').focus();
  $('#exchangeRate').select();
});
$('#closeExchange').addEventListener('click', () => exchangeDialog.close());

function updateExchangeExample() {
  const rate = Number($('#exchangeRate').value) || 0;
  const unitPrice = pdfState.rows[0] ? pdfState.rows[0].unitPrice : 19.2;
  $('#exchangeExample').textContent = `$${unitPrice.toFixed(2)} × ${rate.toFixed(4)} = ¥${(unitPrice * rate).toFixed(2)}`;
}
$('#exchangeRate').addEventListener('input', updateExchangeExample);

function dataUrlToBuffer(dataUrl) {
  const binary = atob(dataUrl.split(',')[1]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

async function exportRmbWorkbook(rate) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('价格核验');
  const headers = ['ITEM', 'OUR REF.', 'HS CODE', 'PICTURE', 'DESCRIPTION', 'O.E. REF.', 'QUANTITY', 'UNIT PRICE (USD)', 'AMOUNT (USD)', 'DEL. WEEK', '单价（人民币）'];
  worksheet.addRow(headers);
  const border = {
    top: { style: 'thin', color: { argb: 'FF777777' } },
    left: { style: 'thin', color: { argb: 'FF777777' } },
    bottom: { style: 'thin', color: { argb: 'FF777777' } },
    right: { style: 'thin', color: { argb: 'FF777777' } }
  };
  worksheet.getRow(1).height = 30;
  worksheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14936C' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = border;
  });

  for (const item of pdfState.rows) {
    const row = worksheet.addRow([
      item.item,
      item.ourRef,
      item.hsCode,
      '',
      item.description,
      item.oeRef,
      item.quantity,
      item.unitPrice,
      item.amount,
      item.delivery,
      Math.round((item.unitPrice * rate + 1e-9) * 100) / 100
    ]);
    row.height = 48;
    row.eachCell((cell) => {
      cell.border = border;
      cell.alignment = { vertical: 'middle', wrapText: true };
    });
    row.getCell(8).numFmt = '$#,##0.00';
    row.getCell(9).numFmt = '$#,##0.00';
    row.getCell(11).numFmt = '¥#,##0.00';
    if (item.photo) {
      const imageId = workbook.addImage({ buffer: dataUrlToBuffer(item.photo), extension: 'png' });
      worksheet.addImage(imageId, {
        tl: { col: 3.12, row: row.number - 1 + 0.1 },
        ext: { width: 62, height: 44 },
        editAs: 'oneCell'
      });
    }
  }

  const totalRow = worksheet.addRow(['', '', '', '', 'Total Amount', '', pdfState.rows.reduce((sum, item) => sum + item.quantity, 0), '', pdfState.totalUsd, '', '']);
  totalRow.height = 28;
  totalRow.eachCell((cell) => {
    cell.border = border;
    cell.font = { bold: true };
  });
  totalRow.getCell(9).numFmt = '$#,##0.00';
  const rateRow = worksheet.addRow([`汇率：1 USD = ${rate.toFixed(4)} CNY`]);
  worksheet.mergeCells(rateRow.number, 1, rateRow.number, headers.length);
  rateRow.getCell(1).alignment = { horizontal: 'right' };
  rateRow.getCell(1).font = { color: { argb: 'FF65766D' }, size: 10 };

  const widths = [7, 14, 16, 14, 24, 48, 12, 18, 17, 12, 20];
  widths.forEach((width, index) => worksheet.getColumn(index + 1).width = width);
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${pdfState.fileName.replace(/\.pdf$/i, '')}_价格核验.xlsx`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

$('#exchangeForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const rate = Number($('#exchangeRate').value);
  if (!Number.isFinite(rate) || rate <= 0) {
    showToast('请输入有效汇率');
    return;
  }
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await exportRmbWorkbook(rate);
    exchangeDialog.close();
    $('#pdfActionTitle').textContent = `已按汇率 ${rate.toFixed(4)} 完成人民币价格核验`;
    $('#pdfActionText').textContent = 'Excel 已新增“单价（人民币）”列，可再次修改汇率并导出。';
    showToast('人民币价格核验完成，Excel 已开始下载');
  } catch (error) {
    showToast('Excel 导出失败，请重试。');
  } finally {
    button.disabled = false;
  }
});
