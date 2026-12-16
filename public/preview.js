/* FileDesk 预览页：PDF 用浏览器内置阅读器；xlsx/csv/docx/txt 在前端解析渲染。
   全部离线完成，不依赖任何外部 CDN。 */
(function () {
  "use strict";

  var q = new URLSearchParams(location.search);
  var path = q.get("path") || "";
  var name = path.split("/").pop() || path;
  var ext = (name.split(".").pop() || "").toLowerCase();
  /* embed=1：在 App 内同页打开（没有多窗口），返回按钮要回到列表 */
  var embed = q.get("embed") === "1";
  /* Android 壳注入的原生桥：下载交给系统下载管理器 */
  var bridge = window.FileDeskBridge || null;

  var stage = document.getElementById("stage");
  var fname = document.getElementById("fname");
  var fmeta = document.getElementById("fmeta");

  fname.textContent = name;
  document.title = name + " · 预览";

  document.getElementById("btn-close").onclick = function () {
    if (embed) {
      if (window.history.length > 1) history.back();
      else location.href = "/";
      return;
    }
    if (window.history.length > 1) window.close();
    else location.href = "/";
  };
  document.getElementById("btn-download").onclick = function () {
    if (bridge && bridge.download) {
      bridge.download(JSON.stringify([path]), name);
      return;
    }
    /* 与主应用一致：先换一次性下载票据，再让浏览器原生流式下载，避免大文件整包进内存 */
    var xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/fs/download/ticket");
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onload = function () {
      var payload = null;
      try { payload = JSON.parse(xhr.responseText || "{}"); } catch (e) { payload = null; }
      if (xhr.status !== 200 || !payload || !payload.ok || !payload.result) {
        return fail((payload && payload.error) || "下载失败");
      }
      var a = document.createElement("a");
      a.href = "/api/fs/download/ticket?id=" + encodeURIComponent(payload.result.id);
      a.rel = "noopener";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    };
    xhr.onerror = function () { fail("下载失败"); };
    xhr.send(JSON.stringify({ paths: [path], name: name }));
  };

  function fail(msg) {
    stage.classList.remove("noscroll");
    stage.innerHTML = "";
    var box = document.createElement("div");
    box.className = "err";
    var h = document.createElement("h3");
    h.textContent = "无法预览";
    var p = document.createElement("p");
    p.textContent = String(msg || "");
    box.appendChild(h);
    box.appendChild(p);
    stage.appendChild(box);
  }

  function fmt(n) {
    if (!n && n !== 0) return "";
    if (n === 0) return "0 B";
    var u = ["B", "KB", "MB", "GB", "TB"];
    var i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
    return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + " " + u[i];
  }

  function rawUrl() {
    return "/api/fs/raw?path=" + encodeURIComponent(path);
  }

  function fetchBytes() {
    return fetch(rawUrl(), { credentials: "same-origin" }).then(function (r) {
      if (!r.ok) {
        if (r.status === 401) throw new Error("登录已过期，请回到文件管理器重新登录");
        throw new Error("读取文件失败（HTTP " + r.status + "）");
      }
      return r.arrayBuffer();
    });
  }

  /* ---------------- ZIP（xlsx / docx 都是 zip） ---------------- */

  function u16(v, o) { return v.getUint16(o, true); }
  function u32(v, o) { return v.getUint32(o, true); }

  function readZip(buf) {
    var v = new DataView(buf);
    var eocd = -1;
    for (var i = buf.byteLength - 22; i >= 0 && i >= buf.byteLength - 65558; i--) {
      if (u32(v, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("不是有效的 zip 文件");
    var count = u16(v, eocd + 10);
    var cdOff = u32(v, eocd + 16);
    var entries = {};
    var p = cdOff;
    var dec = new TextDecoder("utf-8");
    for (var k = 0; k < count; k++) {
      if (u32(v, p) !== 0x02014b50) break;
      var method = u16(v, p + 10);
      var csize = u32(v, p + 20);
      var usize = u32(v, p + 24);
      var nlen = u16(v, p + 28);
      var elen = u16(v, p + 30);
      var clen = u16(v, p + 32);
      var lho = u32(v, p + 42);
      var nm = dec.decode(new Uint8Array(buf, p + 46, nlen));
      entries[nm] = { method: method, csize: csize, usize: usize, offset: lho };
      p += 46 + nlen + elen + clen;
    }
    return {
      names: function () { return Object.keys(entries); },
      has: function (n) { return !!entries[n]; },
      get: function (n) { return entries[n]; },
      bytes: function (n) {
        var e = entries[n];
        if (!e) return null;
        var lnlen = u16(v, e.offset + 26);
        var lelen = u16(v, e.offset + 28);
        var start = e.offset + 30 + lnlen + lelen;
        return new Uint8Array(buf, start, e.csize || e.usize);
      },
      text: async function (n) {
        var e = entries[n];
        if (!e) return null;
        var b = this.bytes(n);
        var out = b;
        if (e.method === 8) {
          out = await inflateRaw(b);
        } else if (e.method !== 0) {
          throw new Error("不支持的压缩方式：" + e.method);
        }
        return new TextDecoder("utf-8").decode(out);
      },
    };
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("浏览器版本过旧，不支持解压，请升级浏览器");
    }
    var ds = new DecompressionStream("deflate-raw");
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function xmlDoc(text) {
    return new DOMParser().parseFromString(text, "application/xml");
  }

  /* ---------------- XLSX ---------------- */

  function colToNum(ref) {
    var m = /^([A-Z]+)(\d+)$/.exec(ref || "");
    if (!m) return null;
    var c = 0;
    for (var i = 0; i < m[1].length; i++) c = c * 26 + (m[1].charCodeAt(i) - 64);
    return { col: c - 1, row: Number(m[2]) - 1 };
  }

  function numToCol(n) {
    var s = "";
    n = n + 1;
    while (n > 0) {
      var r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function sharedStrings(doc) {
    var out = [];
    if (!doc) return out;
    var sis = doc.getElementsByTagName("si");
    for (var i = 0; i < sis.length; i++) {
      var ts = sis[i].getElementsByTagName("t");
      var s = "";
      for (var j = 0; j < ts.length; j++) s += ts[j].textContent || "";
      out.push(s);
    }
    return out;
  }

  function sheetRows(doc, sst) {
    var rows = [];
    var maxCol = 0;
    var rowEls = doc.getElementsByTagName("row");
    for (var i = 0; i < rowEls.length; i++) {
      var rowEl = rowEls[i];
      var rIdx = Number(rowEl.getAttribute("r")) - 1;
      if (!(rIdx >= 0)) rIdx = rows.length;
      var cells = [];
      var cs = rowEl.getElementsByTagName("c");
      for (var j = 0; j < cs.length; j++) {
        var c = cs[j];
        var ref = colToNum(c.getAttribute("r")) || { col: cells.length };
        var t = c.getAttribute("t");
        var val = "";
        var isNum = false;
        if (t === "s") {
          var vv = c.getElementsByTagName("v")[0];
          val = vv ? (sst[Number(vv.textContent)] || "") : "";
        } else if (t === "inlineStr") {
          var isEl = c.getElementsByTagName("is")[0];
          val = isEl ? isEl.textContent : "";
        } else if (t === "b") {
          var bv = c.getElementsByTagName("v")[0];
          val = bv && bv.textContent === "1" ? "TRUE" : "FALSE";
        } else {
          var v2 = c.getElementsByTagName("v")[0];
          if (v2) {
            val = v2.textContent;
            isNum = t !== "str" && t !== "e" && isFinite(Number(val));
            if (isNum) {
              var f = Number(val);
              if (f !== 0 && Math.abs(f) < 1e-4) val = String(f);
              else val = String(Number(f.toPrecision(12)));
            }
          }
        }
        cells[ref.col] = { v: val, num: isNum };
        if (ref.col + 1 > maxCol) maxCol = ref.col + 1;
      }
      rows[rIdx] = { cells: cells };
    }
    for (var r = 0; r < rows.length; r++) if (!rows[r]) rows[r] = { cells: [] };
    return { rows: rows, maxCol: maxCol };
  }

  function renderSheet(data) {
    var wrap = document.createElement("div");
    wrap.className = "sheet-wrap";
    var tbl = document.createElement("table");
    tbl.className = "sheet";
    var thead = document.createElement("thead");
    var trh = document.createElement("tr");
    var corner = document.createElement("th");
    corner.className = "rownum";
    trh.appendChild(corner);
    for (var c = 0; c < data.maxCol; c++) {
      var th = document.createElement("th");
      th.textContent = numToCol(c);
      trh.appendChild(th);
    }
    thead.appendChild(trh);
    tbl.appendChild(thead);
    var tbody = document.createElement("tbody");
    var limit = Math.min(data.rows.length, 2000);
    for (var r = 0; r < limit; r++) {
      var tr = document.createElement("tr");
      var rn = document.createElement("td");
      rn.className = "rownum";
      rn.textContent = String(r + 1);
      tr.appendChild(rn);
      for (var cc = 0; cc < data.maxCol; cc++) {
        var cell = data.rows[r].cells[cc];
        var td = document.createElement("td");
        if (cell) {
          td.textContent = cell.v;
          if (cell.num) td.className = "num";
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    stage.appendChild(wrap);
    if (data.rows.length > limit) {
      var note = document.createElement("p");
      note.className = "sheet-note";
      note.style.cssText = "padding:0 24px 24px;color:var(--dim);font-size:12px";
      note.textContent = "仅显示前 " + limit + " 行（共 " + data.rows.length + " 行）。";
      stage.appendChild(note);
    }
    fmeta.textContent = data.rows.length + " 行 × " + data.maxCol + " 列";
  }

  async function showXlsx(buf) {
    var zip = readZip(buf);
    var sstXml = zip.has("xl/sharedStrings.xml") ? await zip.text("xl/sharedStrings.xml") : null;
    var sst = sharedStrings(sstXml ? xmlDoc(sstXml) : null);

    var sheets = [];
    if (zip.has("xl/workbook.xml")) {
      var wb = xmlDoc(await zip.text("xl/workbook.xml"));
      var rels = {};
      if (zip.has("xl/_rels/workbook.xml.rels")) {
        var rd = xmlDoc(await zip.text("xl/_rels/workbook.xml.rels"));
        var rs = rd.getElementsByTagName("Relationship");
        for (var i = 0; i < rs.length; i++) {
          var id = rs[i].getAttribute("Id");
          var tgt = rs[i].getAttribute("Target") || "";
          tgt = tgt.replace(/^\/?xl\//, "").replace(/^\.\//, "");
          rels[id] = tgt;
        }
      }
      var shs = wb.getElementsByTagName("sheet");
      for (var j = 0; j < shs.length; j++) {
        var rId = shs[j].getAttribute("r:id") ||
          shs[j].getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
        var target = rels[rId] || ("worksheets/sheet" + (j + 1) + ".xml");
        sheets.push({ name: shs[j].getAttribute("name") || ("Sheet" + (j + 1)), file: "xl/" + target.replace(/^xl\//, "") });
      }
    }
    if (!sheets.length) {
      sheets.push({ name: "Sheet1", file: "xl/worksheets/sheet1.xml" });
    }

    var tabs = document.createElement("div");
    tabs.className = "sheet-tabs";
    stage.appendChild(tabs);

    async function open(idx) {
      for (var k = 0; k < tabs.children.length; k++) {
        tabs.children[k].className = k === idx ? "on" : "";
      }
      var olds = stage.querySelectorAll(".sheet-wrap, .sheet-note");
      for (var o = 0; o < olds.length; o++) olds[o].remove();
      var s = sheets[idx];
      if (!zip.has(s.file)) {
        var e = document.createElement("div");
        e.className = "err";
        e.innerHTML = "<p>找不到工作表数据</p>";
        stage.appendChild(e);
        return;
      }
      var doc = xmlDoc(await zip.text(s.file));
      renderSheet(sheetRows(doc, sst));
    }

    if (sheets.length > 1) {
      sheets.forEach(function (s, idx) {
        var b = document.createElement("button");
        b.textContent = s.name;
        b.onclick = function () { open(idx); };
        tabs.appendChild(b);
      });
    }
    await open(0);
  }

  /* ---------------- DOCX ---------------- */

  async function showDocx(buf) {
    var zip = readZip(buf);
    if (!zip.has("word/document.xml")) throw new Error("不是有效的 docx 文件");
    var xml = await zip.text("word/document.xml");
    var doc = xmlDoc(xml);
    var wrap = document.createElement("div");
    wrap.className = "docx";
    var ps = doc.getElementsByTagName("w:p");
    for (var i = 0; i < ps.length; i++) {
      var p = document.createElement("p");
      var ts = ps[i].getElementsByTagName("w:t");
      var text = "";
      for (var j = 0; j < ts.length; j++) text += ts[j].textContent || "";
      if (!text.trim()) { continue; }
      p.textContent = text;
      var st = ps[i].getElementsByTagName("w:pStyle");
      if (st.length) {
        var sv = (st[0].getAttribute("w:val") || "").toLowerCase();
        if (/heading|^h\d$/.test(sv)) {
          p.style.fontWeight = "600";
          p.style.fontSize = "17px";
        }
      }
      wrap.appendChild(p);
    }
    if (!wrap.children.length) {
      wrap.innerHTML = "<p>（文档没有可提取的文字，可能是纯图片内容）</p>";
    }
    var host = document.createElement("div");
    host.appendChild(wrap);
    stage.appendChild(host);
    fmeta.textContent = "docx · 纯文本渲染";
  }

  /* ---------------- 入口 ---------------- */

  var IMG = "png jpg jpeg gif webp bmp avif svg ico".split(" ");
  var VIDEO = "mp4 m4v webm mov mkv".split(" ");
  var AUDIO = "mp3 flac wav m4a ogg".split(" ");
  var TEXT = "txt md json csv log xml yml yaml ini conf js ts css html cjs mjs py sh go rs java c h sql".split(" ");

  async function main() {
    if (!path) return fail("缺少文件路径");

    if (ext === "pdf") {
      /* Android WebView 没有内置 PDF 阅读器，iframe 里只会是一片空白 */
      if (/FileDeskApp/.test(navigator.userAgent)) {
        stage.innerHTML = "";
        var pdfBox = document.createElement("div");
        pdfBox.className = "err";
        var pdfH = document.createElement("h3");
        pdfH.textContent = "此设备无法内嵌预览 PDF";
        var pdfP = document.createElement("p");
        pdfP.textContent = "可以用右上角的「下载」保存后，用系统里的 PDF 阅读器打开。";
        var pdfBtn = document.createElement("button");
        pdfBtn.textContent = "下载这份 PDF";
        pdfBtn.className = "primary";
        pdfBtn.onclick = function () {
          document.getElementById("btn-download").click();
        };
        pdfBox.appendChild(pdfH);
        pdfBox.appendChild(pdfP);
        pdfBox.appendChild(pdfBtn);
        stage.appendChild(pdfBox);
        fmeta.textContent = "PDF";
        return;
      }
      stage.classList.add("noscroll");
      var ifr = document.createElement("iframe");
      ifr.src = "/api/fs/inline?path=" + encodeURIComponent(path);
      ifr.title = name;
      stage.innerHTML = "";
      stage.appendChild(ifr);
      fmeta.textContent = "PDF";
      return;
    }

    if (IMG.indexOf(ext) >= 0) {
      stage.classList.add("noscroll");
      stage.innerHTML = "";
      var img = document.createElement("img");
      img.src = rawUrl();
      img.style.cssText = "max-width:100%;max-height:100%;display:block;margin:auto";
      img.onerror = function () { fail("浏览器无法解码此图片"); };
      var box = document.createElement("div");
      box.style.cssText = "height:100%;display:flex;align-items:center;justify-content:center;padding:16px";
      box.appendChild(img);
      stage.appendChild(box);
      fmeta.textContent = "图片";
      return;
    }

    if (VIDEO.indexOf(ext) >= 0 || AUDIO.indexOf(ext) >= 0) {
      stage.classList.add("noscroll");
      stage.innerHTML = "";
      var media = document.createElement(VIDEO.indexOf(ext) >= 0 ? "video" : "audio");
      media.src = rawUrl();
      media.controls = true;
      media.autoplay = true;
      media.style.cssText = "max-width:100%;max-height:100%;display:block;margin:auto";
      var mb = document.createElement("div");
      mb.style.cssText = "height:100%;display:flex;align-items:center;justify-content:center;padding:16px";
      mb.appendChild(media);
      stage.appendChild(mb);
      fmeta.textContent = VIDEO.indexOf(ext) >= 0 ? "视频" : "音频";
      return;
    }

    var head = await fetch(rawUrl(), { method: "HEAD", credentials: "same-origin" }).catch(function () { return null; });
    var expect = head && head.ok ? Number(head.headers.get("content-length") || 0) : 0;
    if (expect > 80 * 1024 * 1024) {
      throw new Error("文件较大（" + fmt(expect) + "），在线预览会占用大量内存，请直接下载后打开");
    }
    var buf = await fetchBytes();
    fmeta.textContent = fmt(buf.byteLength);

    if (ext === "xlsx" || ext === "xlsm" || ext === "xltx") {
      stage.innerHTML = "";
      await showXlsx(buf);
      return;
    }
    if (ext === "docx" || ext === "docm") {
      stage.innerHTML = "";
      await showDocx(buf);
      return;
    }
    if (ext === "xls" || ext === "doc" || ext === "ppt" || ext === "pptx") {
      throw new Error("旧版二进制格式（" + ext + "）暂不支持在线预览，请下载后用本地 Office 打开。");
    }

    // 其余按文本处理
    var text = new TextDecoder("utf-8").decode(buf);
    if (ext === "csv") {
      stage.innerHTML = "";
      renderCsv(text);
      return;
    }
    stage.innerHTML = "";
    var pre = document.createElement("pre");
    pre.className = "text";
    pre.textContent = text.length > 2e6 ? text.slice(0, 2e6) + "\n\n…（内容过长，仅显示前 2MB）" : text;
    stage.appendChild(pre);
    fmeta.textContent = fmt(buf.byteLength) + " · 文本";
  }

  function renderCsv(text) {
    var rows = [];
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length && rows.length < 2000; i++) {
      if (!lines[i] && i === lines.length - 1) continue;
      rows.push(parseCsvLine(lines[i]));
    }
    var data = {
      rows: rows.map(function (r) {
        return {
          cells: r.map(function (c) { return { v: c, num: c !== "" && isFinite(Number(c)) }; }),
        };
      }),
      maxCol: rows.reduce(function (a, r) { return Math.max(a, r.length); }, 0),
    };
    renderSheet(data);
  }

  function parseCsvLine(line) {
    var out = [], cur = "", inQ = false;
    for (var i = 0; i < line.length; i++) {
      var ch = line[i];
      if (inQ) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; }
          else inQ = false;
        } else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ",") { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  }

  main().catch(function (e) { fail(e && e.message ? e.message : e); });
})();