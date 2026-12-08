// ==UserScript==
// @name         Cloudflare Workers 编辑器 · 移动端代码助手（多站点版）
// @namespace    cf-workers-buddy
// @version      4.3.39
// @description  Worker 代码编辑页右下角圆形按钮，点开竖向弹出：全选 / 清空（可撤销）/ 粘贴 / 复制 / 诊断 / 快捷导航（KV/D1/R2/DNS/缓存/API）；另：dash 里「输入名称以确认删除」弹窗自动出现「一键填入」按钮。
// @author       Youtube:好软推荐 https://www.youtube.com/@%E5%A5%BD%E8%BD%AF%E6%8E%A8%E8%8D%90
// @match        https://dash.cloudflare.com/*
// @match        https://*.quick-edit-workers.devprod.cloudflare.dev/*
// @include      /^https:\/\/[^/]*quick-edit-workers[^/]*\.devprod\.cloudflare\.dev\//
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
  多站点扩展说明
  ===============================================================
  只在 Worker 代码编辑页显示圆形工具按钮（由 isEditorPage() 精确判断），
  其它页面不显示。
  「删除确认一键填入」独立于适配器，在 dash.cloudflare.com 所有页面生效（Pages / Workers / KV / D1 等）。

  核心层（圆形主按钮 + 竖向弹出菜单、postMessage 通信、剪贴板）与站点无关。
  要支持新网站，只需两步：

  1) 在上方 UserScript 头里增加 @match / @include：
       - 顶层管理页 URL
       - 若编辑器位于跨域 iframe，还要加该 iframe 的 URL

  2) 在 SITE_ADAPTERS 数组中新增一个适配器对象，字段如下：
       {
         id, label,
         topMatch(url)           -> bool   当前顶层页面是否属于该站点
         frameMatch(url)         -> bool   当前 iframe 是否是该站点的编辑器
         findInput(win)          -> el     返回编辑器输入元素
         doSelectAll(win)        -> Promise<{ok,method}> 全选（异步确认选区）
         doClear(win)            -> Promise<{ok,method}> 清空（重试+确认已空）
         doInsert(win,text,replaceAll) -> Promise<{ok,method}> 插入/替换全文（多策略+确认）
         doGetText(win)          -> Promise<string|null> 读取全文（复制，先聚焦再读）
         diagnose(win)           -> Promise<string>  (可选，含聚焦前后对比)
       }

  如需限定某个网站的具体页面才显示按钮，在 isEditorPage() 中按站点追加 URL 判断。
  参考下方 Cloudflare Workers 适配器即可。
  ===============================================================
*/

(function () {
  'use strict';

  var VERSION = '4.3.39';
  var CMD = '__wbCfCmd';
  var RES = '__wbCfRes';
  var STYLE_ID = 'wb-cf-style';
  var isTop = (window.top === window.self);

  /* ==================== 通用工具 ==================== */
  function dispatchKey(win, el, key, code, vk, opts) {
    opts = opts || {};
    var base = {
      key: key, code: code, keyCode: vk, which: vk,
      ctrlKey: !!opts.ctrl, metaKey: !!opts.meta,
      shiftKey: !!opts.shift, altKey: !!opts.alt,
      bubbles: true, cancelable: true, composed: true
    };
    try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
    try { el.dispatchEvent(new win.KeyboardEvent('keydown', base)); return true; }
    catch (e3) { return false; }
  }

  function isEditContextSelected(el) {
    try {
      var ec = el && el.editContext;
      return !!(ec && typeof ec.text === 'string' && ec.text.length > 0 &&
        ec.selectionStart === 0 && ec.selectionEnd === ec.text.length);
    } catch (e) { return false; }
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // 轮询等待条件成立。编辑器对合成按键的响应经常是异步的（选区/删除晚一拍才落到
  // EditContext 上），旧版同步检查会误判失败——这是「清空偶发失败、多点几下又可以」的主因。
  function waitFor(fn, timeoutMs) {
    var t0 = Date.now();
    return new Promise(function (resolve) {
      (function check() {
        var v = false;
        try { v = !!fn(); } catch (e) {}
        if (v) return resolve(true);
        if (Date.now() - t0 >= timeoutMs) return resolve(false);
        setTimeout(check, 30);
      })();
    });
  }

  function pickMonacoEditor(win) {
    try {
      var m = win.monaco;
      if (!m || !m.editor || typeof m.editor.getEditors !== 'function') return null;
      var eds = m.editor.getEditors(), best = null, bestScore = -1;
      for (var i = 0; i < eds.length; i++) {
        var ed = eds[i];
        if (!ed.getModel || !ed.getModel()) continue;
        var score = 1;
        try {
          var node = ed.getDomNode && ed.getDomNode();
          var r = node && node.getBoundingClientRect();
          if (r) score += Math.min(r.width * r.height, 10000000);
        } catch (e) {}
        if (score > bestScore) { bestScore = score; best = ed; }
      }
      return best;
    } catch (e) { return null; }
  }

  function monacoSelectAll(win) {
    try {
      var ed = pickMonacoEditor(win);
      var model = ed && ed.getModel();
      if (model && ed.setSelection) {
        ed.setSelection(model.getFullModelRange());
        if (ed.focus) ed.focus();
        return true;
      }
    } catch (e) {}
    return false;
  }

  function monacoSelectionIsFull(win) {
    try {
      var ed = pickMonacoEditor(win);
      var model = ed && ed.getModel();
      var sel = ed && ed.getSelection && ed.getSelection();
      if (!model || !sel) return false;
      var full = model.getFullModelRange();
      return sel.startLineNumber === full.startLineNumber &&
        sel.startColumn === full.startColumn &&
        sel.endLineNumber === full.endLineNumber &&
        sel.endColumn === full.endColumn;
    } catch (e) { return false; }
  }

  function monacoGetText(win) {
    try {
      var ed = pickMonacoEditor(win);
      var model = ed && ed.getModel();
      if (model && model.getValue) return model.getValue();
      var m = win.monaco;
      if (m && m.editor && typeof m.editor.getModels === 'function') {
        var models = m.editor.getModels();
        if (models.length && models[0].getValue) return models[0].getValue();
      }
    } catch (e) {}
    return null;
  }

  function monacoReplaceRange(win, text, fullRange) {
    try {
      var ed = pickMonacoEditor(win);
      var model = ed && ed.getModel();
      if (!model || !ed.executeEdits) return false;
      var range = fullRange ? model.getFullModelRange()
        : (ed.getSelection && ed.getSelection());
      if (!range) return false;
      ed.executeEdits('wb-insert', [{
        range: range, text: text, forceMoveMarkers: true
      }]);
      if (ed.focus) ed.focus();
      return true;
    } catch (e) { return false; }
  }

  // 当前全文：EditContext 优先，其次 Monaco model，最后才 textarea.value
  // （Monaco 的隐藏 textarea 里往往只有局部内容，旧版把它排在 Monaco 前面会复制到残缺代码）。
  function editorText(win, el) {
    var ecText = null;
    try {
      var ec = el && el.editContext;
      if (ec && typeof ec.text === 'string') ecText = ec.text;
    } catch (e) {}
    if (ecText) return ecText;
    var mt = monacoGetText(win);
    if (mt) return mt;
    // EditContext 为 '' 不能盖住 Monaco 的非空文本（失焦时它会被清零）；
    // textarea.value 只在没有 EditContext/Monaco 时才用，它往往只有局部内容，
    // 拿它做撤销快照会把残缺代码恢复回去。
    if (ecText !== null) return ecText;
    if (mt !== null) return mt;
    if (el && typeof el.value === 'string') return el.value;
    return null;
  }

  function selectionRange(win, el, textLen) {
    try {
      var ec = el && el.editContext;
      if (ec && typeof ec.selectionStart === 'number' && typeof ec.selectionEnd === 'number') {
        return { start: Math.min(ec.selectionStart, ec.selectionEnd),
                 end: Math.max(ec.selectionStart, ec.selectionEnd) };
      }
    } catch (e) {}
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      return { start: Math.min(el.selectionStart, el.selectionEnd),
               end: Math.max(el.selectionStart, el.selectionEnd) };
    }
    return { start: textLen, end: textLen };
  }

  function isFullySelected(win, el) {
    if (isEditContextSelected(el)) return true;
    if (monacoSelectionIsFull(win)) return true;
    var txt = editorText(win, el);
    if (txt !== null && txt.length === 0) return true;
    if (el && typeof el.selectionStart === 'number' && txt !== null) {
      return el.selectionStart === 0 && el.selectionEnd === txt.length && txt.length > 0;
    }
    try {
      var sel = win.getSelection && win.getSelection();
      if (sel && txt !== null && txt.length > 0) return sel.toString().length === txt.length;
    } catch (e) {}
    return false;
  }

  function focusEditor(el) {
    var win = el && el.ownerDocument && el.ownerDocument.defaultView;
    try { if (win) win.focus(); } catch (e) {}
    try { el.focus({ preventScroll: true }); }
    catch (e) { try { el.focus(); } catch (e2) {} }
    // PC 诊断：iframe 未聚焦时 el.focus() 不生效，activeElement 仍是 BODY。
    // 兜底：给输入区 tabindex 再聚焦，并对编辑器表面发 mousedown。
    try {
      var doc = el.ownerDocument;
      if (doc && doc.activeElement !== el) {
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        el.focus({ preventScroll: true });
      }
      if (doc && doc.activeElement !== el && win) {
        var surface = doc.querySelector('.monaco-editor .view-lines') ||
          doc.querySelector('.monaco-editor') || el;
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) {
          try {
            surface.dispatchEvent(new win.MouseEvent(t,
              { bubbles: true, cancelable: true, view: win }));
          } catch (e) {}
        });
        el.focus({ preventScroll: true });
      }
    } catch (e) {}
  }

  // 关键教训（v4.3.4 真机翻车）：点顶层悬浮按钮时编辑器 iframe 已失焦，
  // VSCode 会把 EditContext 文本/选区清成 0（诊断：hasFocus false、
  // activeElement BODY、文本长度 0，但代码明明在）。旧版无条件先 focus
  // 再发 Ctrl+A 所以能用；v4.3.4 先读文本、读到 '' 就判定「代码已为空」
  // 直接返回，全选/清空什么指令都不发。所以任何读文本/选区之前必须先
  // focus，并等 EditContext 把文本回填；等不到也照常发指令，绝不凭 ''
  // 判定编辑器为空。真空编辑器会多等这 400ms，可接受。
  async function focusAndSettle(win, adapter) {
    var el = adapter.findInput(win);
    if (!el) return null;
    focusEditor(el);
    await waitFor(function () {
      var t = editorText(win, adapter.findInput(win) || el);
      return t !== null && t.length > 0;
    }, 400);
    return adapter.findInput(win) || el;
  }

  /* ==================== 站点适配器注册表（扩展点） ==================== */
  var SITE_ADAPTERS = [
    {
      id: 'cloudflare-workers',
      label: 'Cloudflare Workers',
      topMatch: function (url) { return /dash\.cloudflare\.com\/[^/]+\/workers\//.test(url); },
      frameMatch: function (url) {
        return /quick-edit-workers[^/]*\.devprod\.cloudflare\.dev/.test(url);
      },
      findInput: function (win) {
        var doc = win.document;
        var sels = [
          '.native-edit-context',
          'textarea.inputarea',
          '.monaco-editor textarea',
          'textarea[aria-label*="ditor"]',
          'textarea',
          '[contenteditable="true"]'
        ];
        var seen = [], best = null, bestScore = -Infinity;
        for (var i = 0; i < sels.length; i++) {
          var list = doc.querySelectorAll(sels[i]);
          for (var j = 0; j < list.length; j++) {
            var el = list[j];
            if (seen.indexOf(el) !== -1) continue;
            seen.push(el);
            // 类别优先（靠前选择器权重高），同类比可见面积和焦点；
            // 旧版取第一个匹配，页面上有隐藏/查找框时可能选错输入区。
            var score = (sels.length - i) * 100000000;
            try {
              var r = el.getBoundingClientRect && el.getBoundingClientRect();
              if (r) score += Math.min(r.width * r.height, 10000000);
            } catch (e) {}
            if (doc.activeElement === el) score += 50000000;
            if (score > bestScore) { bestScore = score; best = el; }
          }
        }
        return best;
      },
      doSelectAll: async function (win, tries) {
        var el = await focusAndSettle(win, this);
        if (!el) return { ok: false, method: '未找到编辑器输入区' };
        tries = tries || 3;
        for (var a = 1; a <= tries; a++) {
          el = this.findInput(win) || el;
          // VSCode Web / EditContext：单个干净的 Ctrl+A（不要叠 Meta+A、不要 keyup）
          dispatchKey(win, el, 'a', 'KeyA', 65, { ctrl: true });
          if (await waitFor(function () { return isFullySelected(win, el); }, 400)) {
            var t = editorText(win, el);
            return { ok: true, method: t === ''
              ? '已发送全选（回读为空，无法确认选区）'
              : '全选已确认' + (a > 1 ? '（第' + a + '次）' : '') };
          }
          if (monacoSelectAll(win) &&
              await waitFor(function () { return isFullySelected(win, el); }, 250)) {
            return { ok: true, method: 'Monaco API' };
          }
          await sleep(80);
        }
        var ec = el.editContext;
        var detail = (ec && typeof ec.text === 'string')
          ? '选区 ' + ec.selectionStart + '-' + ec.selectionEnd + ' / 全文 ' + ec.text.length
          : '无法读取选区';
        // 旧版这里无条件报成功，掩盖了失败；现在如实报，清空流程据此重试。
        return { ok: false, method: '全选未确认（' + detail + '）' };
      },
      doClear: async function (win) {
        var el = await focusAndSettle(win, this);
        if (!el) return { ok: false, method: '未找到编辑器输入区' };
        var before = editorText(win, el);
        // before 为 '' 也照常发全选+删除：可能是真空，也可能是编辑器未回读，
        // 两种情况发指令都无害；直接返回「已为空」正是 v4.3.4 的 bug。
        var self = this;
        function isEmpty() { return editorText(win, self.findInput(win) || el) === ''; }
        for (var a = 1; a <= 3; a++) {
          el = this.findInput(win) || el;
          var sel = await this.doSelectAll(win, 1);
          if (!sel.ok && before === null) {
            // 读不到全文也无法确认选区时，仍尝试删除，最后以「是否为空」判定
          }
          var strategies = [
            ['Delete', function () { dispatchKey(win, el, 'Delete', 'Delete', 46, {}); }],
            ['Backspace', function () { dispatchKey(win, el, 'Backspace', 'Backspace', 8, {}); }],
            ['execCommand delete', function () {
              try { el.focus({ preventScroll: true }); } catch (e) {}
              try { win.document.execCommand('delete'); } catch (e) {}
            }],
            ['beforeinput 删除', function () {
              try {
                el.dispatchEvent(new win.InputEvent('beforeinput', {
                  bubbles: true, cancelable: true, composed: true,
                  inputType: 'deleteContentBackward'
                }));
              } catch (e) {}
            }],
            ['Monaco 清空', function () { monacoReplaceRange(win, '', true); }]
          ];
          for (var k = 0; k < strategies.length; k++) {
            var lenBefore = (editorText(win, el) || '').length;
            strategies[k][1]();
            if (await waitFor(isEmpty, 350)) {
              return { ok: true, method: before === ''
                ? '已发送全选+' + strategies[k][0] + '（回读为空，无法确认）'
                : strategies[k][0] + '，已确认清空' + (a > 1 ? '（第' + a + '轮）' : '') };
            }
            var now = editorText(win, el);
            if (now !== null && now.length < lenBefore) break; // 有进展，重新全选再删
            if (now === null) break; // 无法观测，换一轮而不是叠加策略
          }
          await sleep(80);
        }
        var rest = editorText(win, el);
        return { ok: false, method: rest === null
          ? '无法确认是否清空，请看编辑器或点诊断'
          : '删除未生效，还剩 ' + rest.length + ' 字符' };
      },
      // 插入文本（粘贴）。不走编辑器自己的粘贴命令——那条路要调 clipboard.readText()，
      // 移动端/跨域 iframe 里常被权限拦（长按粘贴报错的根源）；这里文本已由顶层拿到，
      // 只负责塞进编辑器，并逐策略确认结果，异常即停，避免重复插入。
      doInsert: async function (win, text, replaceAll) {
        if (typeof text !== 'string' || text.length === 0) {
          return { ok: false, method: '没有可粘贴的文本' };
        }
        if (text.length > 5000000) {
          return { ok: false, method: '文本过大（' + text.length + ' 字符），已拒绝' };
        }
        var el = this.findInput(win);
        if (!el) return { ok: false, method: '未找到编辑器输入区' };
        if (replaceAll) {
          var c = await this.doClear(win);
          if (!c.ok) return { ok: false, method: '清空未确认，已中止粘贴：' + c.method };
          el = this.findInput(win) || el;
        }
        el = await focusAndSettle(win, this) || el;
        var before = editorText(win, el);
        var observable = before !== null && before.length > 0;
        var range = selectionRange(win, el, before === null ? 0 : before.length);
        var expected = before === null ? null
          : before.slice(0, range.start) + text + before.slice(range.end);
        var self = this;
        function current() { return editorText(win, self.findInput(win) || el); }
        function domSnippetPresent() {
          try {
            var lines = win.document.querySelector('.view-lines');
            if (!lines) return false;
            var dom = lines.textContent || '';
            if (!dom) return false;
            var meaningful = text.split('\n')
              .map(function (l) { return l.trim(); })
              .filter(function (l) { return l.length >= 8; });
            // PC 端渲染行虚拟化：光标在末尾时只渲染尾部行，首尾都探
            var probes = [meaningful[0], meaningful[meaningful.length - 1]];
            return probes.some(function (p) {
              return !!p && dom.indexOf(p.slice(0, 40)) !== -1;
            });
          } catch (e) { return false; }
        }
        function cursorAdvanced() {
          var r = selectionRange(win, self.findInput(win) || el, 0);
          return r.end >= range.start + Math.floor(text.length * 0.9);
        }
        function done() {
          var cur = current();
          if (expected !== null && cur === expected) return true;
          if (cur !== null && cur.length > 0 &&
              cur.indexOf(text.slice(0, 200)) !== -1) return true;
          // 回读为空/不完整时用渲染行 + 光标位置独立确认
          return domSnippetPresent() || cursorAdvanced();
        }
        var strategies = [
          ['Monaco API', function () { return monacoReplaceRange(win, text, false); }],
          ['execCommand insertText', function () {
            try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
            try {
              // 大文本分片插入：单次 14 万字符 insertText 可能被编辑器吞掉
              var CHUNK = 32768;
              if (text.length <= CHUNK) {
                return win.document.execCommand('insertText', false, text);
              }
              for (var i = 0; i < text.length; i += CHUNK) {
                if (!win.document.execCommand('insertText', false,
                    text.slice(i, i + CHUNK))) return i > 0;
              }
              return true;
            } catch (e) { return false; }
          }],
          ['paste 事件', function () {
            try {
              var dt = new win.DataTransfer();
              dt.setData('text/plain', text);
              var ev;
              try {
                ev = new win.ClipboardEvent('paste', {
                  bubbles: true, cancelable: true, composed: true, clipboardData: dt
                });
              } catch (e) {
                ev = new win.Event('paste', { bubbles: true, cancelable: true, composed: true });
              }
              if (!ev.clipboardData) {
                try { Object.defineProperty(ev, 'clipboardData', { value: dt }); } catch (e) {}
              }
              try { el.focus({ preventScroll: true }); } catch (e) {}
              el.dispatchEvent(ev);
              return true;
            } catch (e) { return false; }
          }],
          ['beforeinput 插入', function () {
            try {
              var dt = null;
              try { dt = new win.DataTransfer(); dt.setData('text/plain', text); } catch (e) {}
              el.dispatchEvent(new win.InputEvent('beforeinput', {
                bubbles: true, cancelable: true, composed: true,
                inputType: 'insertFromPaste', data: text, dataTransfer: dt
              }));
              return true;
            } catch (e) { return false; }
          }],
          ['textupdate 事件', function () {
            try {
              var ec = el.editContext;
              if (!ec || typeof win.TextUpdateEvent !== 'function') return false;
              var ev = new win.TextUpdateEvent('textupdate', {
                text: text,
                updateRangeStart: range.start, updateRangeEnd: range.end,
                selectionStart: range.start + text.length,
                selectionEnd: range.start + text.length
              });
              ec.dispatchEvent(ev);
              return true;
            } catch (e) { return false; }
          }]
        ];
        // 大文本插入后编辑器回读可能滞后，验证等待按大小缩放（真机证据：
        // 粘贴 64649 字符实际成功，600ms 时回读只有 5 字符，被误报失败）。
        var verifyMs = 600 + Math.min(6000, Math.floor(text.length / 20));
        for (var k = 0; k < strategies.length; k++) {
          var pre = current();
          var sent = false;
          try { sent = !!strategies[k][1](); } catch (e) {}
          if (!sent && k === 0) continue; // Monaco 不存在时直接下一策略
          if (await waitFor(done, sent ? verifyMs : 200)) {
            return { ok: true, method: strategies[k][0] + '，已确认 ' + text.length + ' 字符' };
          }
          // 下结论前重新聚焦再读一次：失焦/滞后都会让回读变小甚至为 0。
          await focusAndSettle(win, this);
          if (done()) {
            return { ok: true, method: strategies[k][0] + '，已确认 ' + text.length + ' 字符' };
          }
          var cur = current();
          if (cur !== null && pre !== null && cur !== pre) {
            var expLen = expected === null ? null : expected.length;
            // 大粘贴后回读只有一小截且是预期内容的子串：更像 EditContext
            // 只回读局部或更新滞后，而不是真截断。不当失败，警告用户确认；
            // 小粘贴的部分插入仍按异常停手（防重复逻辑不变）。
            if (expLen !== null && expLen >= 5000 && cur.length < expLen / 10 &&
                expected.indexOf(cur) !== -1) {
              return { ok: true, method: strategies[k][0] + ' 已发送，回读不完整（' +
                cur.length + '/' + expLen + '），请看编辑器确认' };
            }
            // 已发生变化但不是预期结果（截断/重复/格式被改）：停手，避免越塞越乱
            return { ok: false, method: strategies[k][0] + ' 后内容异常（当前 ' +
              cur.length + ' 字符，预期 ' + (expLen === null ? '未知' : expLen) +
              '），已停止，文本还在粘贴框里' };
          }
          if (!observable && sent) {
            // 渲染行也为空 = 确实没插入（PC 端 execCommand 可能假成功），
            // 安全地试下一种策略；渲染行有内容才停手防重复。
            var domEmpty = true;
            try {
              var vl = win.document.querySelector('.view-lines');
              domEmpty = !vl || !(vl.textContent || '').trim();
            } catch (e) {}
            if (!domEmpty || k === strategies.length - 1) {
              return { ok: false, method: strategies[k][0] +
                ' 已发送但回读为空，无法确认是否插入，已停止避免重复；请看编辑器确认，文本还在粘贴框里' };
            }
          }
          el = this.findInput(win) || el;
        }
        return { ok: false, method: '各插入方式都未生效，文本还在粘贴框里，可用输入法粘贴兜底' };
      },
      doGetText: async function (win) {
        // 快照/复制同样必须先聚焦：失焦读到 '' 会让撤销快照为空、复制误报代码为空。
        var el = await focusAndSettle(win, this);
        if (!el) return monacoGetText(win);
        return editorText(win, el);
      },
      diagnose: async function (win) {
        var L = [];
        L.push('--- 编辑器 iframe 诊断 ---');
        L.push('URL: ' + location.href.split('?')[0]);
        L.push('hasFocus: ' + win.document.hasFocus() + ' / visibility: ' + win.document.visibilityState);
        L.push('native-edit-context: ' + win.document.querySelectorAll('.native-edit-context').length);
        L.push('monaco: ' + !!(win.monaco && win.monaco.editor) +
          (win.monaco && win.monaco.editor && win.monaco.editor.getEditors
            ? '（编辑器 ' + win.monaco.editor.getEditors().length + ' 个）' : ''));
        L.push('textarea: ' + win.document.querySelectorAll('textarea').length);
        var tas = win.document.querySelectorAll('textarea'), taLens = [];
        for (var ti = 0; ti < tas.length; ti++) {
          taLens.push(typeof tas[ti].value === 'string' ? tas[ti].value.length : '?');
        }
        L.push('textarea value 长度: ' + (taLens.join(',') || '无'));
        L.push('view-line 数: ' + win.document.querySelectorAll('.view-line').length);
        L.push('全局探针: require=' + typeof win.require + ' / vscode=' + !!win.vscode);
        var el = this.findInput(win);
        L.push('输入区: ' + (el ? el.tagName + '.' + el.className : '无'));
        L.push('activeElement: ' + (win.document.activeElement
          ? win.document.activeElement.tagName + '.' + win.document.activeElement.className : '无'));
        if (el && el.editContext) {
          L.push('聚焦前 EditContext 文本长度: ' + (el.editContext.text || '').length +
            ' / 选区: ' + el.editContext.selectionStart + '-' + el.editContext.selectionEnd);
        }
        var txt = el ? editorText(win, el) : null;
        L.push('聚焦前可读全文长度: ' + (txt === null ? '读不到' : txt.length));
        if (el) {
          var el2 = await focusAndSettle(win, this);
          L.push('聚焦后 activeElement: ' + (win.document.activeElement
            ? win.document.activeElement.tagName + '.' + win.document.activeElement.className : '无'));
          if (el2 && el2.editContext) {
            L.push('聚焦后 EditContext 文本长度: ' + (el2.editContext.text || '').length +
              ' / 选区: ' + el2.editContext.selectionStart + '-' + el2.editContext.selectionEnd);
          }
          var txt2 = el2 ? editorText(win, el2) : null;
          L.push('聚焦后可读全文长度: ' + (txt2 === null ? '读不到' : txt2.length));
        }
        return L.join('\n');
      }
    }
    // 新增站点：在此处追加适配器对象
  ];

  function findAdapterForTop() {
    for (var i = 0; i < SITE_ADAPTERS.length; i++) {
      if (SITE_ADAPTERS[i].topMatch(location.href)) return SITE_ADAPTERS[i];
    }
    return null;
  }
  function findAdapterForFrame() {
    for (var i = 0; i < SITE_ADAPTERS.length; i++) {
      if (SITE_ADAPTERS[i].frameMatch(location.href)) return SITE_ADAPTERS[i];
    }
    return null;
  }

  /* 只在 Worker 代码编辑页显示按钮 —— 多站点扩展时在此追加判断 */
  function isEditorPage() {
    var p = location.pathname;
    // /<account>/workers/services/edit/<name>[/<env>]   经典编辑页
    // /<account>/workers/edit/<name>                     新版编辑页
    // /<account>/workers/<name>/edit                     另一版编辑页
    if (/\/workers\/(services\/)?edit([\/?]|$)/.test(p)) return true;
    if (/\/workers\/[^/]+\/edit([\/?]|$)/.test(p)) return true;
    return false;
  }

  /* ==================== 子帧：编辑器 iframe 内执行 ==================== */
  if (!isTop) {
    var frameAdapter = findAdapterForFrame();
    if (frameAdapter) {
      window.addEventListener('message', function (e) {
        // 只接受 dash 顶层发来的命令；旧版不验来源、回复用 '*'，
        // 任何能嵌这个 iframe 的页面都能发 clear/getText 拿走或清空代码。
        if (e.origin !== 'https://dash.cloudflare.com') return;
        if (!e.data || e.data[CMD] !== true) return;
        var id = e.data.id, cmd = e.data.cmd, payload = e.data.payload || {};
        function reply(ok, method, extra) {
          var msg = { __wbCfRes: true, id: id, ok: !!ok, method: method || '' };
          if (extra) { for (var k in extra) msg[k] = extra[k]; }
          try { window.parent.postMessage(msg, 'https://dash.cloudflare.com'); } catch (err) {}
        }
        (async function () {
          try {
            if (cmd === 'ping') {
              reply(true);
            } else if (cmd === 'selectAll') {
              var r = await frameAdapter.doSelectAll(window);
              reply(r.ok, r.method);
            } else if (cmd === 'clear') {
              var c = await frameAdapter.doClear(window);
              reply(c.ok, c.method);
            } else if (cmd === 'insertText' || cmd === 'replaceAll') {
              var ins = await frameAdapter.doInsert(
                window, payload.text || '', cmd === 'replaceAll');
              reply(ins.ok, ins.method);
            } else if (cmd === 'getText') {
              var txt = await frameAdapter.doGetText(window);
              reply(txt !== null, txt !== null ? '已读取' : '读取失败', { text: txt === null ? '' : txt });
            } else if (cmd === 'diagnose') {
              reply(true, '', { diag: frameAdapter.diagnose ? await frameAdapter.diagnose(window) : '' });
            } else {
              reply(false, '未知命令');
            }
          } catch (err) {
            reply(false, '异常: ' + String(err).slice(0, 120));
          }
        })();
      });
    }
    if (frameAdapter || location.hostname !== 'dash.cloudflare.com') {
      return; // 编辑器 iframe / 其他站点 iframe 内不注入按钮
    }
    // 被浮层嵌套的 dash 页：继续往下走（删除确认填入生效，悬浮 UI 由 inject 抑制）
  }

  /* ==================== 删除确认弹窗：一键填入（dash 所有页面通用） ====================
     识别「输入 xxx 以确认」/「Type xxx to confirm」类弹窗，在输入框下方加一个按钮，
     点一下就把要求输入的名称填进去（会触发 React 的 input 事件，删除按钮随即可点）。 */
  (function setupConfirmFill() {
    var ROW_ATTR = 'data-wb-cf-fill';
    var FILL_STYLE_ID = 'wb-cf-fill-style';
    var PATTERNS = [
      /输入\s*[“"「『‘']?\s*(.{1,100}?)\s*[”"」』’']?\s*以\s*(?:确认|继续|删除)/,
      /(?:type|enter)\s+["“'‘]?\s*(.{1,100}?)\s*["”'’]?\s+(?:below\s+)?to\s+(?:confirm|continue|delete|proceed)/i
    ];
    var INPUT_SEL = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])' +
      ':not([type="password"]):not([type="file"]):not([type="button"]):not([type="submit"]),textarea';

    function visible(el) {
      return !!(el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length));
    }

    function ensureFillStyle() {
      if (document.getElementById(FILL_STYLE_ID)) return;
      var s = document.createElement('style');
      s.id = FILL_STYLE_ID;
      s.textContent = [
        '[' + ROW_ATTR + ']{display:flex;justify-content:flex-end;box-sizing:border-box;',
        'width:100%;flex:0 0 100%;margin:8px 0 0;padding:0;}',
        '.wb-cf-fill-btn{-webkit-appearance:none;appearance:none;box-sizing:border-box;height:32px;',
        'padding:0 14px 0 12px;margin:0;border:0;border-radius:999px;background:#f6821f;color:#1a1206;',
        'display:inline-flex;align-items:center;gap:7px;cursor:pointer;',
        'font:600 13px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;',
        'box-shadow:0 1px 3px rgba(0,0,0,.25);touch-action:manipulation;',
        '-webkit-tap-highlight-color:transparent;transition:transform .1s,filter .15s,background .2s;}',
        '.wb-cf-fill-btn:hover{filter:brightness(1.06);}',
        '.wb-cf-fill-btn:active{transform:scale(.96);}',
        '.wb-cf-fill-btn svg{width:14px;height:14px;display:block;flex:none;}',
        '.wb-cf-fill-btn code{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
        'padding:3px 7px;border-radius:6px;background:rgba(0,0,0,.14);',
        'font:600 12px/1 ui-monospace,"SF Mono",Menlo,Consolas,monospace;}',
        '.wb-cf-fill-btn[data-done]{background:#1a7f37;color:#fff;}',
        '.wb-cf-fill-btn[data-done] code{display:none;}',
        '.wb-cf-fill-btn:focus-visible{outline:2px solid #f6821f;outline-offset:2px;}',
        /* 行内模式：贴在「输入 xxx 以确认。」这句话的末尾 */
        '[' + ROW_ATTR + '][data-inline]{display:inline-flex;vertical-align:middle;width:auto;flex:none;',
        'margin:0 0 0 8px;justify-content:flex-start;}',
        '[data-inline] .wb-cf-fill-btn{height:24px;padding:0 10px 0 8px;gap:5px;font-size:12px;}',
        '[data-inline] .wb-cf-fill-btn svg{width:12px;height:12px;}',
        '[data-inline] .wb-cf-fill-btn code{display:none;}'
      ].join('');
      (document.head || document.documentElement).appendChild(s);
    }

    function extractValue(text, input, container) {
      var cap = '';
      for (var i = 0; i < PATTERNS.length; i++) {
        var m = PATTERNS[i].exec(text);
        if (m && m[1]) { cap = m[1].trim(); break; }
      }
      var ph = (input.placeholder || '').trim();
      var val = cap;
      // 占位符通常就是要输入的名称；若截取结果混入了「复制」之类的图标文字，以占位符为准
      if (ph && cap && cap !== ph && cap.indexOf(ph) === 0) val = ph;
      // 句式没匹配上时的兜底：弹窗里同时有「输入/键入/type」和「确认/confirm」，且文字里出现了占位符
      if (!val && ph && text.indexOf(ph) !== -1 &&
          /(输入|键入|type|enter)/i.test(text) && /(确认|confirm)/i.test(text)) val = ph;
      val = val.replace(/\s*(复制|Copy)$/i, '').trim();
      if (!val) {
        var chip = cap ? container.querySelector('code,kbd,samp') : null;
        val = chip ? (chip.textContent || '').trim() : '';
      }
      return val.length >= 1 && val.length <= 100 ? val : '';
    }

    function matchesSentence(text) {
      for (var i = 0; i < PATTERNS.length; i++) if (PATTERNS[i].test(text)) return true;
      return false;
    }
    // 在容器里往下找，直到找到「刚好包住整句话」的最小元素（通常就是那个 <p>）
    function findSentenceEl(container, input) {
      var el = container;
      for (;;) {
        var next = null, kids = el.children;
        for (var i = 0; i < kids.length; i++) {
          if (kids[i].hasAttribute && kids[i].hasAttribute(ROW_ATTR)) continue;
          if (matchesSentence((kids[i].textContent || '').replace(/\s+/g, ' '))) { next = kids[i]; break; }
        }
        if (!next) break;
        el = next;
      }
      if (!matchesSentence((el.textContent || '').replace(/\s+/g, ' '))) return null;
      if (el.contains(input)) return null; // 句子和输入框混在同一块里，退回到输入框下方
      return el;
    }

    function findTargets() {
      var inputs = document.querySelectorAll(INPUT_SEL);
      var out = [];
      for (var i = 0; i < inputs.length; i++) {
        var inp = inputs[i];
        if (inp.disabled || inp.readOnly || !visible(inp)) continue;
        if (inp.closest && inp.closest('.wb-cf-root')) continue;
        var node = inp.parentElement, depth = 0;
        while (node && node !== document.body && depth < 14) {
          // 先用便宜的判据挡住整页容器，避免对大 DOM 反复取 textContent
          if (node.querySelectorAll && node.querySelectorAll('input,textarea').length > 30) break;
          var txt = (node.textContent || '').replace(/\s+/g, ' ');
          if (txt.length > 20000) break; // 已经爬到整个页面了，不是弹窗
          var val = extractValue(txt, inp, node);
          if (val) { out.push({ input: inp, container: node, value: val }); break; }
          node = node.parentElement; depth++;
        }
      }
      return out;
    }

    function nativeSet(inp, val) {
      var proto = inp.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      // 用原型上的 setter 赋值，绕过 React 对 value 的拦截，React 才会认为值变了
      if (desc && desc.set) desc.set.call(inp, val); else inp.value = val;
      try {
        inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: val }));
      } catch (e) {
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // 返回是否已填成功。先走 execCommand（等同真人输入，框架一定认），不行再走原生 setter
    function setValue(inp, val) {
      try { inp.focus(); } catch (e) {}
      try { inp.select(); } catch (e) {}
      var ok = false;
      try { ok = document.execCommand('insertText', false, val); } catch (e) {}
      if (inp.value !== val) nativeSet(inp, val);
      return inp.value === val;
    }

    function buildRow(target) {
      var row = document.createElement('span');
      row.setAttribute(ROW_ATTR, '1');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-cf-fill-btn';
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>' +
        '<span class="wb-cf-fill-t"></span><code></code>';
      // 按下时不抢走输入框焦点，也不让事件冒泡到弹窗的「点外部关闭」逻辑
      ['pointerdown', 'mousedown', 'touchstart'].forEach(function (ev) {
        btn.addEventListener(ev, function (e) { e.stopPropagation(); if (ev === 'mousedown') e.preventDefault(); });
      });
      btn.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        if (!row._input || !row._input.isConnected) return;
        var ok = setValue(row._input, row._value);
        try { console.log('[CF助手] 一键填入', JSON.stringify(row._value), ok ? '成功' : '失败'); } catch (err) {}
        refresh(row);
        if (!ok) { row._label = null; row._t.textContent = '填入失败，再试一次'; }
      });
      row.appendChild(btn);
      row._btn = btn;
      row._t = btn.querySelector('.wb-cf-fill-t');
      row._code = btn.querySelector('code');
      return row;
    }

    // 只在内容真的变了才写 DOM，避免触发 MutationObserver 死循环
    function refresh(row) {
      var done = row._input.value === row._value;
      var label = done ? '已填入' : '一键填入';
      if (row._label !== label) { row._t.textContent = label; row._label = label; }
      if (row._shownValue !== row._value) { row._code.textContent = row._value; row._shownValue = row._value; }
      if (done) { if (!row._btn.hasAttribute('data-done')) row._btn.setAttribute('data-done', '1'); }
      else if (row._btn.hasAttribute('data-done')) row._btn.removeAttribute('data-done');
    }

    function scan() {
      if (document.hidden || !document.body) return;
      var targets = findTargets();
      var keep = [];
      for (var i = 0; i < targets.length; i++) {
        var t = targets[i];
        var row = t.input.__wbFillRow;
        if (!row || !row.isConnected) {
          ensureFillStyle();
          row = buildRow(t);
          var sentence = findSentenceEl(t.container, t.input);
          if (sentence) {
            // 放在「输入 xxx 以确认。」这句话的末尾
            row.setAttribute('data-inline', '1');
            sentence.appendChild(row);
          } else {
            // 句式不规则时：放在输入框下方
            var anchor = t.input;
            while (anchor.parentElement && anchor.parentElement !== t.container &&
                   anchor.parentElement.children.length === 1) anchor = anchor.parentElement;
            if (!anchor.parentElement) continue;
            anchor.insertAdjacentElement('afterend', row);
          }
          t.input.__wbFillRow = row;
        }
        row._input = t.input;
        row._value = t.value;
        refresh(row);
        keep.push(row);
      }
      // 清理弹窗关闭后残留的按钮行
      var all = document.querySelectorAll('[' + ROW_ATTR + ']');
      for (var j = 0; j < all.length; j++) {
        if (keep.indexOf(all[j]) === -1 && all[j].parentNode) all[j].parentNode.removeChild(all[j]);
      }
    }

    var tmr = null;
    function schedule() {
      if (tmr) return;
      tmr = setTimeout(function () { tmr = null; try { scan(); } catch (e) {} }, 150);
    }
    // 只在可能出现确认弹窗时才扫描：旧版全页任何 DOM 变动都触发扫描，
    // 编辑器页 React 频繁更新时会白白耗电/抢主线程。
    new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var added = muts[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n.nodeType !== 1) continue;
          if ((n.matches && n.matches('input,textarea,[role="dialog"],[role="alertdialog"]')) ||
              (n.querySelector && n.querySelector('input,textarea,[role="dialog"],[role="alertdialog"]'))) {
            schedule(); return;
          }
        }
      }
      if (document.querySelector('[' + ROW_ATTR + ']')) schedule();
    }).observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('input', function () {
      if (document.querySelector('[' + ROW_ATTR + ']')) schedule();
    }, true);
    // 弹窗若是预渲染后靠样式切换显示、没有子节点变动，靠点击后扫描兜底
    // （编辑器 iframe 内的点击不会冒泡到顶层，不会因此频繁扫描）
    document.addEventListener('click', schedule, true);
    schedule();

    // 排查用：在控制台执行 __cfFillDebug() 看每个输入框为什么匹配 / 不匹配
    window.__cfFillDebug = function () {
      var rows = [];
      var ins = document.querySelectorAll(INPUT_SEL);
      for (var i = 0; i < ins.length; i++) {
        var inp = ins[i];
        var node = inp.parentElement, hit = '', d = 0;
        while (node && node !== document.body && d < 14) {
          var t = (node.textContent || '').replace(/\s+/g, ' ');
          var v = extractValue(t, inp, node);
          if (v) { hit = v; break; }
          node = node.parentElement; d++;
        }
        rows.push({ placeholder: inp.placeholder, visible: visible(inp), disabled: inp.disabled, readOnly: inp.readOnly, matchedValue: hit });
      }
      console.table(rows);
      return rows;
    };
    try { console.log('[CF助手] v' + VERSION + ' 已加载，删除确认一键填入就绪：' + location.pathname); } catch (e) {}
  })();

  /* ==================== 顶层：圆形主按钮 + 竖向弹出菜单 + 与 iframe 通信 ==================== */
  // 控制台是单页应用：脚本可能在首页加载、之后才跳转到编辑页，所以适配器在 inject() 里持续刷新
  var adapter = findAdapterForTop();

  var IDs = {
    wrap: 'wb-cf-editor-tools',
    fab: 'wb-cf-fab',
    select: 'wb-cf-btn-select',
    clear: 'wb-cf-btn-clear',
    copy: 'wb-cf-btn-copy',
    paste: 'wb-cf-btn-paste',
    diag: 'wb-cf-btn-diag',
    nav: 'wb-cf-btn-nav',
    navPanel: 'wb-cf-nav-panel',
    navFab: 'wb-cf-nav-fab',
    navBar: 'wb-cf-nav-bar',
    overlay: 'wb-cf-overlay',
    toast: 'wb-cf-toast',
    panel: 'wb-cf-diag-panel',
    pastePanel: 'wb-cf-paste-panel',
    style: STYLE_ID
  };

  var SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
  var ICONS = {
    // 主按钮箭头：默认指向上（菜单向上弹出），展开后由 CSS 翻转为指向下（收起）
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 15 12 9 18 15"/></svg>',
    select: SVG_OPEN + '<rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 3"/><path d="M9 12l2 2 4-4"/></svg>',
    copy: SVG_OPEN + '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    clear: SVG_OPEN + '<path d="M4 7h16M10 4h4M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>',
    diag: SVG_OPEN + '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    paste: SVG_OPEN + '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11v6M9.5 14.5L12 17l2.5-2.5"/></svg>',
    nav: SVG_OPEN + '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
    back: SVG_OPEN + '<polyline points="15 5 8 12 15 19"/></svg>',
    forward: SVG_OPEN + '<polyline points="9 5 16 12 9 19"/></svg>',
    home: SVG_OPEN + '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5h4v5"/></svg>',
    refresh: SVG_OPEN + '<path d="M21 12a9 9 0 1 1-2.6-6.4"/><polyline points="21 3 21 9 15 9"/></svg>',
    external: SVG_OPEN + '<path d="M14 4h6v6"/><path d="M20 4L11 13"/><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></svg>',
    sun: SVG_OPEN + '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: SVG_OPEN + '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
    themeAuto: SVG_OPEN + '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></svg>',
    eye: SVG_OPEN + '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    eyeOff: SVG_OPEN + '<path d="M10.7 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 3.9M6.6 6.9C3.9 8.7 2 12 2 12s3.5 7 10 7c1.5 0 2.9-.4 4.1-1"/><path d="M9.9 9.9a3 3 0 1 0 4.2 4.2"/><line x1="3" y1="3" x2="21" y2="21"/></svg>',
    close: SVG_OPEN + '<line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>'
  };

  var pending = {};
  var seq = 0;

  /* ---------- 主题：自动（跟随系统）/ 日间 / 夜间，面板里切换并记住 ---------- */
  var THEME_KEY = 'wb-cf-theme';
  function themePref() {
    try {
      var v = localStorage.getItem(THEME_KEY);
      return v === 'light' || v === 'dark' ? v : 'auto';
    } catch (e) { return 'auto'; }
  }
  function rootClass(extra) {
    var p = themePref();
    return 'wb-cf-root' + (p === 'auto' ? '' : ' wb-cf-' + p) + (extra ? ' ' + extra : '');
  }
  function applyTheme() {
    var p = themePref();
    var roots = document.querySelectorAll('.wb-cf-root');
    for (var i = 0; i < roots.length; i++) {
      roots[i].classList.remove('wb-cf-light');
      roots[i].classList.remove('wb-cf-dark');
      if (p !== 'auto') roots[i].classList.add('wb-cf-' + p);
    }
  }

  /* ---------- 样式 ---------- */
  function ensureStyle() {
    if (document.getElementById(IDs.style)) return;
    var css = [
      /* 液态玻璃配色：半透明渐变 + 背景模糊饱和 + 高光边缘。
         自动模式跟随系统；wb-cf-light / wb-cf-dark 为手动日/夜间覆盖。 */
      '.wb-cf-root{',
      '--bg:rgba(30,36,48,.52);--sheet:linear-gradient(165deg,rgba(54,62,80,.58),rgba(23,27,37,.52) 55%,rgba(16,20,28,.62));--field:rgba(255,255,255,.08);--bd:rgba(255,255,255,.18);--fg:#f2f5fa;--mute:#aeb8c8;--hover:rgba(255,255,255,.12);--press:rgba(255,255,255,.20);--accent:#f6821f;--on-accent:#1a1206;--danger:#ff8a80;--ok:#4cc38a;--shadow:inset 0 1px 0 rgba(255,255,255,.28),inset 0 -1px 0 rgba(255,255,255,.06),0 18px 48px rgba(0,0,0,.45);--fab-bg:rgba(38,45,60,.55);--fab-fg:#ffffff;--fab-ring:rgba(255,255,255,.30);',
      '--font:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif;',
      '--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Courier New",monospace;',
      'font-family:var(--font);-webkit-font-smoothing:antialiased;}',
      '@media (prefers-color-scheme:light){.wb-cf-root{',
      '--bg:rgba(255,255,255,.52);--sheet:linear-gradient(165deg,rgba(255,255,255,.74),rgba(238,243,250,.56) 55%,rgba(224,233,246,.64));--field:rgba(255,255,255,.44);--bd:rgba(90,110,140,.24);--fg:#16202f;--mute:#5a6a80;--hover:rgba(255,255,255,.58);--press:rgba(206,222,242,.68);--accent:#d9650a;--on-accent:#ffffff;--danger:#c62828;--ok:#1a7f37;--shadow:inset 0 1px 0 rgba(255,255,255,.88),inset 0 -1px 0 rgba(255,255,255,.38),0 18px 48px rgba(31,45,71,.24);--fab-bg:rgba(255,255,255,.56);--fab-fg:#16202f;--fab-ring:rgba(255,255,255,.78);',
      '}}',
      '.wb-cf-root.wb-cf-light{',
      '--bg:rgba(255,255,255,.52);--sheet:linear-gradient(165deg,rgba(255,255,255,.74),rgba(238,243,250,.56) 55%,rgba(224,233,246,.64));--field:rgba(255,255,255,.44);--bd:rgba(90,110,140,.24);--fg:#16202f;--mute:#5a6a80;--hover:rgba(255,255,255,.58);--press:rgba(206,222,242,.68);--accent:#d9650a;--on-accent:#ffffff;--danger:#c62828;--ok:#1a7f37;--shadow:inset 0 1px 0 rgba(255,255,255,.88),inset 0 -1px 0 rgba(255,255,255,.38),0 18px 48px rgba(31,45,71,.24);--fab-bg:rgba(255,255,255,.56);--fab-fg:#16202f;--fab-ring:rgba(255,255,255,.78);',
      '}',
      '.wb-cf-root.wb-cf-dark{',
      '--bg:rgba(30,36,48,.52);--sheet:linear-gradient(165deg,rgba(54,62,80,.58),rgba(23,27,37,.52) 55%,rgba(16,20,28,.62));--field:rgba(255,255,255,.08);--bd:rgba(255,255,255,.18);--fg:#f2f5fa;--mute:#aeb8c8;--hover:rgba(255,255,255,.12);--press:rgba(255,255,255,.20);--accent:#f6821f;--on-accent:#1a1206;--danger:#ff8a80;--ok:#4cc38a;--shadow:inset 0 1px 0 rgba(255,255,255,.28),inset 0 -1px 0 rgba(255,255,255,.06),0 18px 48px rgba(0,0,0,.45);--fab-bg:rgba(38,45,60,.55);--fab-fg:#ffffff;--fab-ring:rgba(255,255,255,.30);',
      '}',
      '#' + IDs.wrap + '{position:fixed;right:14px;',
      'bottom:calc(14px + env(safe-area-inset-bottom,0px));',
      'z-index:2147483647;display:flex;flex-direction:column;align-items:center;gap:10px;}',

      /* 主按钮：箭头向上，展开后翻转向下 */
      '.wb-cf-fab{-webkit-appearance:none;appearance:none;box-sizing:border-box;',
      'width:48px;height:48px;padding:0;margin:0;border:1px solid var(--fab-ring);border-radius:50%;',
      'display:inline-flex;align-items:center;justify-content:center;',
      'background:linear-gradient(160deg,rgba(255,255,255,.34),rgba(255,255,255,.05) 45%,rgba(0,0,0,.10)),var(--fab-bg);',
      'color:var(--fab-fg);cursor:pointer;',
      '-webkit-backdrop-filter:blur(18px) saturate(190%);backdrop-filter:blur(18px) saturate(190%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.45),inset 0 -1px 0 rgba(255,255,255,.10),0 10px 28px rgba(0,0,0,.32);',
      'touch-action:manipulation;-webkit-user-select:none;user-select:none;',
      '-webkit-tap-highlight-color:transparent;transition:transform .12s,box-shadow .2s;}',
      '.wb-cf-fab svg{width:22px;height:22px;display:block;transition:transform .3s cubic-bezier(.3,.8,.3,1);}',
      '.wb-cf-fab:active{transform:scale(.92);}',
      '.wb-cf-open .wb-cf-fab svg{transform:rotate(180deg);}',

      /* 功能按钮：圆形彩色，向上依次弹出 */
      '.wb-cf-tool{-webkit-appearance:none;appearance:none;box-sizing:border-box;',
      'width:40px;height:40px;padding:0;margin:0;border:1px solid rgba(255,255,255,.38);border-radius:50%;',
      'display:inline-flex;align-items:center;justify-content:center;color:#fff;cursor:pointer;',
      'background-image:linear-gradient(160deg,rgba(255,255,255,.42),rgba(255,255,255,.06) 45%,rgba(0,0,0,.14));',
      '-webkit-backdrop-filter:blur(14px) saturate(180%);backdrop-filter:blur(14px) saturate(180%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.55),inset 0 -1px 0 rgba(255,255,255,.12),0 8px 22px rgba(0,0,0,.30);',
      'touch-action:manipulation;-webkit-user-select:none;user-select:none;',
      '-webkit-tap-highlight-color:transparent;',
      'opacity:0;visibility:hidden;pointer-events:none;transform:translateY(14px) scale(.6);',
      'transition:opacity .16s ease,transform .24s cubic-bezier(.3,.9,.3,1.2),visibility 0s linear .24s;}',
      '.wb-cf-tool svg{width:18px;height:18px;display:block;}',
      /* 移动端没有 hover，展开时在圆钮左侧显示小标签，避免靠猜图标 */
      '.wb-cf-tool::after{content:attr(data-label);position:absolute;right:calc(100% + 8px);top:50%;',
      'transform:translateY(-50%);padding:3px 8px;border-radius:999px;white-space:nowrap;',
      'background:var(--bg);color:var(--fg);border:1px solid var(--bd);',
      '-webkit-backdrop-filter:blur(16px) saturate(180%);backdrop-filter:blur(16px) saturate(180%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 6px 18px rgba(0,0,0,.22);',
      'font-size:11px;line-height:1.4;pointer-events:none;opacity:0;transition:opacity .16s;}',
      '.wb-cf-open .wb-cf-tool::after{opacity:1;}',
      '.wb-cf-tool{position:relative;}',
      '.wb-cf-open .wb-cf-tool{opacity:1;visibility:visible;pointer-events:auto;transform:translateY(0) scale(1);',
      'transition-delay:calc(var(--i,0) * 35ms),calc(var(--i,0) * 35ms),0s;}',
      '.wb-cf-open .wb-cf-tool:active{transform:scale(.88);transition-delay:0s;}',
      '@media (hover:hover){.wb-cf-open .wb-cf-tool:hover{filter:brightness(1.1);}}',
      '.wb-cf-tool:focus-visible,.wb-cf-fab:focus-visible,.wb-cf-text-btn:focus-visible,.wb-cf-icon-btn:focus-visible{',
      'outline:2px solid var(--accent);outline-offset:2px;}',

      /* 提示条 */
      '.wb-cf-toast{position:fixed;left:50%;',
      'bottom:calc(28px + env(safe-area-inset-bottom,0px));',
      'transform:translate(-50%,8px);z-index:2147483647;max-width:86vw;box-sizing:border-box;',
      'display:flex;align-items:center;gap:9px;padding:10px 16px 10px 13px;',
      'background:linear-gradient(160deg,rgba(255,255,255,.22),rgba(255,255,255,.03) 50%),var(--bg);',
      'color:var(--fg);border:1px solid var(--bd);border-radius:999px;',
      'box-shadow:var(--shadow);font-size:13px;line-height:1.2;pointer-events:none;opacity:0;',
      '-webkit-backdrop-filter:blur(24px) saturate(190%);backdrop-filter:blur(24px) saturate(190%);',
      'transition:opacity .22s,transform .22s;}',
      '.wb-cf-toast.wb-cf-show{opacity:1;transform:translate(-50%,0);}',
      '.wb-cf-toast i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--ok);}',
      '.wb-cf-toast.wb-cf-bad i{background:var(--danger);}',
      '.wb-cf-toast span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wb-cf-toast.wb-cf-bad span,.wb-cf-toast.wb-cf-actionable span{white-space:normal;overflow:visible;}',
      '.wb-cf-toast.wb-cf-actionable{pointer-events:auto;cursor:pointer;}',

      /* 诊断面板：居中卡片（手机上贴底） */
      '.wb-cf-mask{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;',
      'display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;',
      'background:rgba(8,12,20,.34);',
      '-webkit-backdrop-filter:blur(10px) saturate(160%);backdrop-filter:blur(10px) saturate(160%);}',
      '.wb-cf-sheet{width:min(640px,100%);height:min(72vh,560px);display:flex;flex-direction:column;',
      'background:var(--sheet);color:var(--fg);border:1px solid var(--bd);border-radius:24px;',
      '-webkit-backdrop-filter:blur(26px) saturate(190%);backdrop-filter:blur(26px) saturate(190%);',
      'box-shadow:var(--shadow);overflow:hidden;}',
      '.wb-cf-sheet-head{display:flex;align-items:center;gap:12px;padding:14px 12px 12px 18px;}',
      '.wb-cf-sheet-title{flex:1;min-width:0;}',
      '.wb-cf-sheet-title b{display:block;font-size:15px;font-weight:600;line-height:1.3;}',
      '.wb-cf-sheet-title small{display:block;margin-top:2px;font-size:12px;color:var(--mute);',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wb-cf-icon-btn{-webkit-appearance:none;appearance:none;flex:none;width:36px;height:36px;padding:0;',
      'border:0;border-radius:10px;background:transparent;color:var(--mute);cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;transition:background .15s,color .15s;}',
      '.wb-cf-icon-btn svg{width:18px;height:18px;display:block;}',
      '.wb-cf-icon-btn:hover{background:var(--hover);color:var(--fg);}',
      '.wb-cf-sheet textarea{flex:1;min-height:0;width:auto;margin:0 18px;box-sizing:border-box;resize:none;',
      'background:var(--field);color:var(--fg);border:1px solid var(--bd);border-radius:14px;',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.22);',
      'padding:12px 14px;font:12.5px/1.65 var(--mono);outline:none;}',
      '.wb-cf-sheet textarea:focus{border-color:var(--accent);}',
      '.wb-cf-sheet-foot{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding:12px 18px 16px;}',
      '.wb-cf-sheet-status{margin:10px 18px 0;font-size:12.5px;line-height:1.5;color:var(--mute);}',
      '.wb-cf-sheet-status.wb-cf-bad{color:var(--danger);}',
      '.wb-cf-text-btn[disabled]{opacity:.45;pointer-events:none;}',
      '.wb-cf-text-btn{-webkit-appearance:none;appearance:none;height:38px;padding:0 18px;margin:0;',
      'border:1px solid var(--bd);border-radius:12px;background:var(--field);color:var(--fg);',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.28);',
      'font:500 13px/1 var(--font);cursor:pointer;touch-action:manipulation;transition:background .15s;}',
      '.wb-cf-text-btn:hover{background:var(--hover);}',
      '.wb-cf-text-btn.wb-cf-primary{background:var(--accent);border-color:transparent;color:var(--on-accent);}',
      '.wb-cf-text-btn.wb-cf-primary:hover{filter:brightness(1.08);}',

      '@media (max-width:640px){',
      '#' + IDs.wrap + '{right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));gap:8px;}',
      '.wb-cf-fab{width:44px;height:44px;}',
      '.wb-cf-tool{width:38px;height:38px;}',
      '.wb-cf-toast{bottom:calc(24px + env(safe-area-inset-bottom,0px));font-size:12.5px;}',
      '.wb-cf-mask{padding:0;align-items:flex-end;}',
      '.wb-cf-sheet{width:100%;height:78vh;border-radius:24px 24px 0 0;border-bottom:0;}',
      '.wb-cf-sheet-foot{padding-bottom:calc(16px + env(safe-area-inset-bottom,0px));}',
      '}',

      /* 快捷导航面板 */
      '.wb-cf-mask.wb-cf-nav-mask{z-index:2147483646;background:transparent;pointer-events:none;',
      '-webkit-backdrop-filter:none;backdrop-filter:none;padding:0;align-items:flex-end;}',
      '.wb-cf-sheet.wb-cf-nav-sheet{position:relative;pointer-events:auto;',
      'width:min(640px,100vw);',
      'height:min(72vh,560px);border-radius:24px 24px 0 0;border-bottom:0;padding-top:44px;',
      'animation:wb-cf-slide-up .34s cubic-bezier(.32,.72,.24,1);}',
      '@keyframes wb-cf-slide-up{from{transform:translateY(100%);}to{transform:translateY(0);}}',
      '@keyframes wb-cf-slide-down{from{transform:translateY(0);}to{transform:translateY(100%);}}',
      '.wb-cf-sheet.wb-cf-nav-sheet.wb-cf-no-anim{animation:none;}',
      '.wb-cf-sheet.wb-cf-nav-sheet.wb-cf-closing{animation:wb-cf-slide-down .34s cubic-bezier(.32,.72,.24,1) forwards;}',
      '@media (max-width:640px){.wb-cf-sheet.wb-cf-nav-sheet{width:100vw;height:78vh;}}',
      '#wb-cf-topbar{position:absolute;top:0;left:0;right:0;z-index:5;height:44px;',
      'display:flex;align-items:center;gap:2px;padding:4px 12px;box-sizing:border-box;',
      'visibility:hidden;opacity:0;pointer-events:none;}',
      '#wb-cf-topbar.wb-cf-on{visibility:visible;opacity:1;pointer-events:auto;}',
      '#wb-cf-topbar .wb-cf-topbar-spacer{flex:1;}',
      '#wb-cf-topbar .wb-cf-topbar-title{flex:none;min-width:0;margin:0 10px 0 2px;',
      'display:flex;align-items:center;gap:7px;',
      'font-size:15px;font-weight:600;color:var(--fg);}',
      '#wb-cf-topbar .wb-cf-topbar-title span{overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;}',
      '#wb-cf-topbar .wb-cf-cloud{-webkit-appearance:none;appearance:none;flex:none;',
      'border:0;background:transparent;padding:2px;cursor:pointer;line-height:0;',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '#wb-cf-topbar .wb-cf-cloud svg{width:30px;height:20px;display:block;}',
      '',
      '.wb-cf-nav-body{flex:1;min-height:0;overflow-y:auto;padding:0 18px 8px;overscroll-behavior:contain;}',
      '.wb-cf-nav-group{margin:12px 0 6px;font-size:12px;font-weight:600;letter-spacing:.05em;color:var(--mute);}',
      '.wb-cf-nav-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;}',
      '.wb-cf-nav-btn{-webkit-appearance:none;appearance:none;box-sizing:border-box;min-height:42px;',
      'border:1px solid var(--bd);border-radius:14px;color:var(--fg);',
      'background:linear-gradient(160deg,rgba(255,255,255,.20),rgba(255,255,255,.02) 55%),var(--field);',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.30);',
      'font:500 13px/1.3 var(--font);cursor:pointer;text-align:left;padding:8px 12px;',
      'display:flex;align-items:center;justify-content:space-between;gap:8px;',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '.wb-cf-nav-btn:active{background:var(--press);}',
      '.wb-cf-nav-del{flex:none;color:var(--mute);font-size:15px;padding:2px 4px;}',
      '.wb-cf-nav-input{width:100%;box-sizing:border-box;height:42px;padding:0 12px;',
      'background:var(--field);color:var(--fg);border:1px solid var(--bd);border-radius:12px;',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.22);',
      'font:13px/1 var(--font);outline:none;}',
      '.wb-cf-nav-input:focus{border-color:var(--accent);}',
      '.wb-cf-nav-row{display:flex;gap:8px;margin-top:8px;}',
      '.wb-cf-nav-row .wb-cf-nav-input{flex:1;min-width:0;width:auto;}',
      '.wb-cf-nav-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;',
      'margin-top:10px;padding:11px 14px;border:1px solid var(--bd);border-radius:14px;',
      'background:linear-gradient(160deg,rgba(255,255,255,.18),rgba(255,255,255,.02) 55%),var(--field);',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.30);font-size:13px;cursor:pointer;}',
      '.wb-cf-seg{display:flex;flex:none;gap:2px;padding:3px;border:1px solid var(--bd);',
      'border-radius:999px;background:var(--field);',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);}',
      '.wb-cf-seg button{-webkit-appearance:none;appearance:none;border:0;background:transparent;',
      'color:var(--mute);font:500 12px/1 var(--font);padding:7px 12px;border-radius:999px;cursor:pointer;',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '.wb-cf-seg button.wb-cf-on{background:var(--accent);color:var(--on-accent);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.45),0 4px 12px rgba(0,0,0,.18);}',
      '.wb-cf-eye-btn{-webkit-appearance:none;appearance:none;flex:none;width:42px;height:42px;padding:0;',
      'border:1px solid var(--bd);border-radius:12px;background:var(--field);color:var(--mute);cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.28);',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '.wb-cf-eye-btn svg{width:19px;height:19px;display:block;}',
      /* 紧凑面板头：图标行在标题上方，主题图标右上角点击切换 */
      '.wb-cf-nav-head{flex-direction:column;align-items:stretch;gap:2px;padding:10px 12px 2px 14px;}',
      '.wb-cf-head-row{display:flex;align-items:center;gap:4px;}',
      '.wb-cf-head-row .wb-cf-sheet-title{flex:1;min-width:0;}',
      '.wb-cf-head-icons{display:flex;gap:2px;margin-right:auto;}',
      '.wb-cf-check{display:flex;align-items:center;gap:5px;flex:none;cursor:pointer;',
      'font-size:12.5px;color:var(--mute);-webkit-user-select:none;user-select:none;}',
      '.wb-cf-check input{width:17px;height:17px;margin:0;accent-color:var(--accent);cursor:pointer;}',
      /* 浮层嵌页：全屏滑入，标签页与当前页不动 */
      '#' + IDs.overlay + '{position:fixed;left:50%;bottom:0;z-index:2147483646;',
      'width:min(640px,100vw);height:min(72vh,560px);padding-top:44px;box-sizing:border-box;',
      'display:flex;flex-direction:column;background:var(--sheet);',
      'border:1px solid var(--bd);border-bottom:0;border-radius:24px 24px 0 0;',
      'box-shadow:0 -18px 50px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.35);',
      '-webkit-backdrop-filter:blur(26px) saturate(190%);backdrop-filter:blur(26px) saturate(190%);',
      'transform:translate(-50%,0);visibility:hidden;}',
      '#' + IDs.overlay + '.wb-cf-show{visibility:visible;}',
      '#' + IDs.overlay + '.wb-cf-closing{transform:translate(-50%,100%);',
      'transition:transform .34s cubic-bezier(.32,.72,.24,1);}',
      '@media (max-width:640px){#' + IDs.overlay + '{width:100vw;height:78vh;}}',
      '@media (min-width:700px){.wb-cf-native-list{display:grid;',
      'grid-template-columns:1fr 1fr;align-content:start;}}',
      '.wb-cf-ov-head{display:flex;align-items:center;gap:2px;flex:none;',
      'padding:calc(6px + env(safe-area-inset-top,0px)) 8px 6px 8px;',
      'border-bottom:1px solid var(--bd);}',
      '.wb-cf-ov-title{flex:1;min-width:0;margin:0 6px;font-size:13.5px;font-weight:600;',
      'color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wb-cf-ov-load{flex:none;height:2px;background:transparent;overflow:hidden;}',
      '.wb-cf-ov-load i{display:block;height:100%;width:38%;background:var(--accent);',
      'border-radius:2px;transform:translateX(-110%);}',
      '.wb-cf-ov-load.wb-cf-on i{animation:wb-cf-slide 1.1s ease-in-out infinite;}',
      '@keyframes wb-cf-slide{0%{transform:translateX(-110%);}100%{transform:translateX(280%);}}',
      '.wb-cf-ov-hint{display:none;flex:none;padding:8px 14px;font-size:12.5px;',
      'color:var(--danger);border-bottom:1px solid var(--bd);}',
      '.wb-cf-ov-hint.wb-cf-on{display:block;}',
      '#' + IDs.overlay + ' iframe{flex:1;min-height:0;width:100%;border:0;background:#fff;}',
      '.wb-cf-native{flex:1;min-height:0;display:none;flex-direction:column;}',
      '.wb-cf-native.wb-cf-on{display:flex;}',
      '.wb-cf-native-search{flex:none;margin:10px 14px 4px;}',
      '.wb-cf-native-list{flex:1;min-height:0;overflow-y:auto;padding:8px 14px 18px;overscroll-behavior:contain;',
      'display:flex;flex-direction:column;gap:8px;}',
      '.wb-cf-native-item{-webkit-appearance:none;appearance:none;text-align:left;cursor:pointer;',
      'border:1px solid var(--bd);border-radius:14px;color:var(--fg);padding:11px 14px;',
      'background:linear-gradient(160deg,rgba(255,255,255,.20),rgba(255,255,255,.02) 55%),var(--field);',
      '-webkit-backdrop-filter:blur(12px) saturate(170%);backdrop-filter:blur(12px) saturate(170%);',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.30);',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '.wb-cf-native-item:active{background:var(--press);}',
      '.wb-cf-native-item b{display:block;font-size:14px;font-weight:600;line-height:1.35;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wb-cf-native-item{position:relative;}',
      '.wb-cf-native-item small{display:block;margin-top:2px;font-size:12px;color:var(--mute);',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:118px;}',
      '.wb-cf-native-item .wb-cf-native-meta{position:absolute;right:12px;top:50%;',
      'transform:translateY(-50%);font-size:12px;color:var(--mute);white-space:nowrap;}',
      '.wb-cf-native-item.wb-cf-has-icon{padding-left:46px;}',
      '.wb-cf-native-icon{position:absolute;left:13px;top:13px;color:#2563eb;line-height:0;}',
      '.wb-cf-native-icon svg{width:20px;height:20px;display:block;}',
      '.wb-cf-native-empty{padding:22px 6px;text-align:center;font-size:13px;color:var(--mute);}',
      '.wb-cf-native-bar{flex:none;display:flex;gap:8px;margin:10px 14px 4px;}',
      '.wb-cf-native-bar .wb-cf-native-search{flex:1;min-width:0;margin:0;}',
      '.wb-cf-native-new{flex:none;height:42px;padding:0 16px;border:0;border-radius:12px;',
      'background:var(--accent);color:var(--on-accent);font:600 13px/1 var(--font);cursor:pointer;',
      'box-shadow:inset 0 1px 0 rgba(255,255,255,.45);touch-action:manipulation;}',
      '.wb-cf-native-form{display:none;flex:none;flex-direction:column;gap:8px;',
      'margin:8px 14px 2px;padding:12px;border:1px solid var(--bd);border-radius:14px;',
      'background:var(--field);}',
      '.wb-cf-native-form.wb-cf-on{display:flex;}',
      '.wb-cf-native-form select{box-sizing:border-box;width:100%;height:42px;',
      'padding:0 10px;border:1px solid var(--bd);',
      'border-radius:12px;background:var(--field);color:var(--fg);font:13px/1 var(--font);}',
      '.wb-cf-native-row{display:flex;gap:8px;align-items:stretch;}',
      '.wb-cf-native-row .wb-cf-native-item{flex:1;min-width:0;}',
      '.wb-cf-native-del{flex:none;width:64px;padding:0 10px;border:1px solid var(--bd);',
      'border-radius:14px;background:var(--field);color:var(--danger);cursor:pointer;',
      'font:500 13px/1 var(--font);touch-action:manipulation;}',
      '.wb-cf-native-del.wb-cf-confirm{background:var(--danger);color:#fff;border-color:transparent;}',
      'select.wb-cf-native-del{flex:none;width:132px;text-align:left;}',
      '@media (max-width:640px){#wb-cf-topbar{gap:0;padding:4px 6px;}',
      '#wb-cf-topbar .wb-cf-topbar-title{font-size:13px;margin-right:4px;}',
      '#wb-cf-topbar .wb-cf-cloud svg{width:24px;height:16px;}',
      '#wb-cf-topbar .wb-cf-check span{display:none;}}',
      '@media (max-width:380px){.wb-cf-nav-grid{gap:6px;}',
      '.wb-cf-nav-btn{font-size:12.5px;padding:7px 10px;min-height:40px;}',
      '.wb-cf-nav-body{padding:0 14px 8px;}}',
      '.wb-cf-nav-toggle small{display:block;color:var(--mute);font-size:11.5px;margin-top:2px;}',
      '.wb-cf-nav-toggle input{width:20px;height:20px;flex:none;accent-color:var(--accent);}',
      '.wb-cf-nav-chips{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 8px;}',
      '.wb-cf-nav-chip{-webkit-appearance:none;appearance:none;box-sizing:border-box;',
      'padding:6px 12px;border:1px solid var(--bd);border-radius:999px;background:var(--field);',
      'color:var(--fg);font:500 12.5px/1.3 var(--font);cursor:pointer;',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '.wb-cf-nav-chip.wb-cf-on{border-color:var(--accent);color:var(--accent);}',
      '.wb-cf-nav-zone-status{margin:0 0 8px;font-size:12px;color:var(--mute);}',
      '#' + IDs.navBar + '{position:fixed;right:72px;',
      'bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483646;',
      'display:flex;gap:2px;padding:4px;border:1px solid var(--bd);border-radius:999px;',
      'background:linear-gradient(160deg,rgba(255,255,255,.24),rgba(255,255,255,.03) 55%),var(--bg);',
      '-webkit-backdrop-filter:blur(20px) saturate(190%);backdrop-filter:blur(20px) saturate(190%);',
      'box-shadow:var(--shadow);}',
      '#' + IDs.navBar + ' button{-webkit-appearance:none;appearance:none;width:40px;height:40px;',
      'padding:0;border:0;border-radius:50%;background:transparent;color:var(--fg);cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;',
      'touch-action:manipulation;-webkit-tap-highlight-color:transparent;}',
      '#' + IDs.navBar + ' button:active{background:var(--press);}',
      '#' + IDs.navBar + ' svg{width:19px;height:19px;display:block;}',
      '@media (max-width:640px){#' + IDs.navBar + '{right:62px;',
      'bottom:calc(10px + env(safe-area-inset-bottom,0px));}',
      '#' + IDs.navBar + ' button{width:36px;height:36px;}}',
      '#' + IDs.navFab + '{position:fixed;right:14px;',
      'bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483647;}',
      '@media (max-width:640px){#' + IDs.navFab + '{right:10px;',
      'bottom:calc(10px + env(safe-area-inset-bottom,0px));}}',

      '@media (prefers-reduced-motion:reduce){',
      '.wb-cf-fab svg,.wb-cf-toast,.wb-cf-tool{transition:none !important;}}'
    ].join('');
    var style = document.createElement('style');
    style.id = IDs.style;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  var editorBusy = false;
  function setBusyUI() {
    var wrap = document.getElementById(IDs.wrap);
    if (wrap) wrap.style.opacity = editorBusy ? '.55' : '';
  }

  function sendToEditor(cmd, payload, cb) {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    payload = payload || {};
    // 编辑类命令串行执行：旧版连点会并发发多条 clear，回复互相抢，
    // 先到的失败提示盖住后到的成功，看起来像「多点几下才可以」。
    var busyCmd = ['selectAll', 'clear', 'getText', 'insertText', 'replaceAll'].indexOf(cmd) !== -1;
    if (busyCmd && editorBusy) {
      cb({ ok: false, method: '上一操作还在执行', busy: true });
      return;
    }
    var timeouts = { selectAll: 6000, clear: 10000, getText: 5000,
                     insertText: 15000, replaceAll: 20000, diagnose: 5000, ping: 2500 };
    var id = 'wb' + Date.now().toString(36) + '-' + (++seq) + '-' +
      Math.random().toString(36).slice(2, 10);
    var done = false;
    if (busyCmd) { editorBusy = true; setBusyUI(); }
    function finish(res) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      delete pending[id];
      if (busyCmd) { editorBusy = false; setBusyUI(); }
      cb(res);
    }
    var timer = setTimeout(function () {
      finish({ ok: false, method: '超时：编辑器 iframe 未响应' });
    }, timeouts[cmd] || 5000);
    pending[id] = { finish: finish, source: null };
    try {
      var frames = document.querySelectorAll('iframe');
      for (var fi = 0; fi < frames.length; fi++) {
        if (/quick-edit-workers/.test(frames[fi].src || '')) {
          frames[fi].focus();
          break;
        }
      }
    } catch (e) {}

    // 只发给一个最像编辑器的 iframe（可见面积最大），旧版群发所有匹配 iframe，
    // 隐藏的旧编辑器先回失败就会抢答。postMessage 也只发给它自己的 origin，不用 '*'。
    var frames = document.querySelectorAll('iframe');
    var target = null, targetOrigin = '', bestArea = -1;
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].src || '';
      if (!adapter.frameMatch(src) || !frames[i].contentWindow) continue;
      var area = 0;
      try {
        var r = frames[i].getBoundingClientRect();
        area = r.width * r.height;
      } catch (e) {}
      if (area >= bestArea) {
        bestArea = area; target = frames[i];
        try { targetOrigin = new URL(src).origin; } catch (e) { targetOrigin = ''; }
      }
    }
    if (!target || !targetOrigin) {
      finish({ ok: false, method: '未找到编辑器 iframe' });
      return;
    }
    pending[id].source = target.contentWindow;
    try {
      target.contentWindow.postMessage({
        __wbCfCmd: true, id: id, cmd: cmd, payload: payload
      }, targetOrigin);
    } catch (e) {
      finish({ ok: false, method: '发送到编辑器失败' });
    }
  }

  window.addEventListener('message', function (e) {
    if (!/^https:\/\/[^/]*quick-edit-workers[^/]*\.devprod\.cloudflare\.dev$/.test(e.origin)) return;
    if (!e.data || e.data[RES] !== true) return;
    var p = pending[e.data.id];
    if (!p) return;
    if (p.source && e.source !== p.source) return;
    p.finish({ ok: e.data.ok, method: e.data.method, diag: e.data.diag, text: e.data.text });
  });

  /* ---------- 提示条：ok=false 时圆点变红 ---------- */
  function toast(msg, ok, action) {
    ensureStyle();
    var t = document.getElementById(IDs.toast);
    if (!t) {
      t = document.createElement('div');
      t.id = IDs.toast;
      t.className = rootClass('wb-cf-toast');
      t.setAttribute('role', 'status');
      t.innerHTML = '<i></i><span></span>';
      document.body.appendChild(t);
    }
    t.querySelector('span').textContent = msg;
    if (ok === false) t.classList.add('wb-cf-bad'); else t.classList.remove('wb-cf-bad');
    t.onclick = null;
    if (action && action.fn) {
      t.classList.add('wb-cf-actionable');
      t.onclick = function () {
        t.classList.remove('wb-cf-show');
        action.fn();
      };
    } else {
      t.classList.remove('wb-cf-actionable');
    }
    // 强制回流，保证连续点击时动画能重新触发
    void t.offsetWidth;
    t.classList.add('wb-cf-show');
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.classList.remove('wb-cf-show'); },
      action ? 9000 : (ok === false ? 4500 : 2600));
  }

  /* ---------- 展开 / 收起 ---------- */
  function setOpen(open) {
    var wrap = document.getElementById(IDs.wrap);
    if (!wrap) return;
    if (open) wrap.classList.add('wb-cf-open'); else wrap.classList.remove('wb-cf-open');
    var fab = document.getElementById(IDs.fab);
    if (fab) {
      fab.setAttribute('aria-expanded', open ? 'true' : 'false');
      fab.title = open ? '收起代码工具' : '展开代码工具';
      fab.setAttribute('aria-label', fab.title);
    }
  }
    // 点击功能按钮不会自动折叠；只有再点主按钮才收起
  function mkTool(id, title, color, icon, order, handler, label) {
    var b = document.createElement('button');
    b.id = id;
    b.type = 'button';
    b.className = 'wb-cf-tool';
    b.title = title;
    b.setAttribute('data-label', label || title);
    b.setAttribute('aria-label', title);
    b.style.backgroundColor = color; // CSS 渐变高光层叠在颜色之上（液态玻璃）
    b.style.setProperty('--i', String(order));
    b.innerHTML = icon;
    b.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      handler(e);
    });
    return b;
  }

  function mkFab() {
    var b = document.createElement('button');
    b.id = IDs.fab;
    b.type = 'button';
    b.className = 'wb-cf-fab';
    b.title = '展开代码工具';
    b.setAttribute('aria-label', '展开代码工具');
    b.setAttribute('aria-expanded', 'false');
    b.innerHTML = ICONS.chevron;
    b.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var wrap = document.getElementById(IDs.wrap);
      if (!wrap) return;
      setOpen(!wrap.classList.contains('wb-cf-open'));
    });
    return b;
  }

  /* ---------- 剪贴板（顶层，用户手势上下文） ---------- */
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }
  function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        function () { return true; },
        function () { return legacyCopy(text); }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  /* ---------- 工具动作 ---------- */
  function doSelect() {
    sendToEditor('selectAll', function (res) {
      if (res.ok) toast('已全选（' + (res.method || '编辑器') + '）', true);
      else toast('全选失败：' + (res.method || '未知原因'), false);
    });
  }

  // 恢复快照（撤销清空/粘贴）。失败时把快照放进粘贴框，文本不丢。
  function restoreSnapshot(snapshot, why) {
    sendToEditor('replaceAll', { text: snapshot }, function (res) {
      if (res.ok) toast('已恢复' + (why || '') + '的代码（' + snapshot.length + ' 字符）', true);
      else {
        toast('恢复失败：' + (res.method || '未知'), false);
        openPasteSheet(snapshot, '恢复未成功，原代码在下面框里，没有丢。可以再点「清空并粘贴」重试。');
      }
    });
  }

  // 清空：先快照再清，清完 9 秒内点提示条可撤销（旧版无确认无撤销，误触即丢未部署代码）
  function doClear() {
    sendToEditor('getText', function (snap) {
      if (!snap.ok && snap.busy) { toast(snap.method, false); return; }
      var snapshot = snap.ok ? (snap.text || '') : null;
      sendToEditor('clear', function (res) {
        if (!res.ok) { toast('清空失败：' + (res.method || '未知原因'), false); return; }
        if (snapshot) {
          toast('已清空（' + (res.method || '') + '）· 点此撤销', true, {
            fn: function () { restoreSnapshot(snapshot, '清空前'); }
          });
        } else {
          toast('已清空（' + (res.method || '') + '）', true);
        }
      });
    });
  }

  function doCopy() {
    sendToEditor('getText', function (res) {
      if (!res.ok) { toast('读取代码失败：' + (res.method || '未知'), false); return; }
      if (!res.text) { toast('代码为空，没有可复制的', true); return; }
      writeClipboard(res.text).then(function (ok) {
        if (ok) toast('已复制全部代码（' + res.text.length + ' 字符）', true);
        else toast('复制失败，请全选后手动复制', false);
      });
    });
  }

  /* ---------- 粘贴：绕开编辑器自己的粘贴命令 ----------
     长按编辑器选「粘贴」报错、输入法粘贴却可以，原因在编辑器那条路要调
     clipboard.readText() 主动读剪贴板（移动端/跨域 iframe 常被权限拦），
     输入法则是把文字以输入事件直接送进来。这里复刻后者：
     先在顶层（用户点击手势内）试读剪贴板，读不到就开一个普通文本框，
     让用户在框里长按/输入法粘贴（普通框不受那条权限限制），确认后再把
     文本经 postMessage 送进编辑器插入，全程不调编辑器的粘贴命令。 */
  function closePasteSheet() {
    var p = document.getElementById(IDs.pastePanel);
    if (p && p.parentNode) p.parentNode.removeChild(p);
  }

  function openPasteSheet(initialText, note) {
    closePasteSheet();
    ensureStyle();
    var mask = document.createElement('div');
    mask.id = IDs.pastePanel;
    mask.className = rootClass('wb-cf-mask');
    mask.addEventListener('click', function (e) { if (e.target === mask) closePasteSheet(); });

    var sheet = document.createElement('div');
    sheet.className = 'wb-cf-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '粘贴代码');

    var head = document.createElement('div');
    head.className = 'wb-cf-sheet-head';
    var titleBox = document.createElement('div');
    titleBox.className = 'wb-cf-sheet-title';
    var b1 = document.createElement('b');
    b1.textContent = '粘贴代码';
    var s1 = document.createElement('small');
    s1.textContent = note || '确认内容后再插入，不会自动部署';
    titleBox.appendChild(b1);
    titleBox.appendChild(s1);
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'wb-cf-icon-btn';
    x.title = '关闭';
    x.setAttribute('aria-label', '关闭');
    x.innerHTML = ICONS.close;
    x.addEventListener('click', closePasteSheet);
    head.appendChild(titleBox);
    head.appendChild(x);
    sheet.appendChild(head);

    var ta = document.createElement('textarea');
    ta.spellcheck = false;
    ta.placeholder = '在这里长按粘贴，或用输入法粘贴…';
    ta.value = initialText || '';
    sheet.appendChild(ta);

    var status = document.createElement('div');
    status.className = 'wb-cf-sheet-status';
    sheet.appendChild(status);

    var foot = document.createElement('div');
    foot.className = 'wb-cf-sheet-foot';
    function mkBtn(text, primary, fn) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-cf-text-btn' + (primary ? ' wb-cf-primary' : '');
      btn.textContent = text;
      btn.addEventListener('click', fn);
      foot.appendChild(btn);
      return btn;
    }
    var cancelBtn = mkBtn('取消', false, closePasteSheet);
    var insertBtn = mkBtn('插入到光标', false, function () { submitPaste(false); });
    var replaceBtn = mkBtn('清空并粘贴', true, function () { submitPaste(true); });
    var restoreBtn = mkBtn('恢复原代码', false, function () {
      if (sheet._snapshot) restoreSnapshot(sheet._snapshot, '粘贴前');
    });
    restoreBtn.style.display = 'none';
    sheet.appendChild(foot);
    mask.appendChild(sheet);
    document.body.appendChild(mask);

    function refreshStatus(msg, bad) {
      var n = ta.value.length;
      status.textContent = (msg ? msg + ' · ' : '') + '当前 ' + n + ' 字符' +
        (n > 2000000 ? '（很大，插入可能较慢）' : '');
      status.className = 'wb-cf-sheet-status' + (bad ? ' wb-cf-bad' : '');
      insertBtn.disabled = replaceBtn.disabled = n === 0;
    }
    ta.addEventListener('input', function () { refreshStatus(); });
    refreshStatus();
    if (!ta.value) { try { ta.focus(); } catch (e) {} }

    function submitPaste(replaceAll) {
      var text = ta.value;
      if (!text) { refreshStatus('框里是空的，先粘贴进来', true); return; }
      insertBtn.disabled = replaceBtn.disabled = cancelBtn.disabled = true;
      refreshStatus(replaceAll ? '正在清空并粘贴…' : '正在插入…');
      // 先快照原代码，粘贴成功可撤销，失败可恢复
      sendToEditor('getText', function (snap) {
        if (!snap.ok && snap.busy) {
          refreshStatus(snap.method, true);
          insertBtn.disabled = replaceBtn.disabled = cancelBtn.disabled = false;
          return;
        }
        var snapshot = snap.ok ? (snap.text || '') : null;
        if (snapshot) { sheet._snapshot = snapshot; }
        sendToEditor(replaceAll ? 'replaceAll' : 'insertText', { text: text }, function (res) {
          insertBtn.disabled = replaceBtn.disabled = cancelBtn.disabled = false;
          if (res.ok) {
            closePasteSheet();
            if (snapshot) {
              toast('已粘贴 ' + text.length + ' 字符（' + res.method + '），未部署 · 点此撤销', true, {
                fn: function () { restoreSnapshot(snapshot, '粘贴前'); }
              });
            } else {
              toast('已粘贴 ' + text.length + ' 字符（' + res.method + '），未部署', true);
            }
          } else {
            // 失败不关框：文本还在，用户可重试或改用输入法直接粘进编辑器
            refreshStatus('粘贴失败：' + (res.method || '未知'), true);
            if (snapshot) restoreBtn.style.display = '';
          }
        });
      });
    }
  }

  function doPaste() {
    // 必须在点击手势内同步发起 readText，晚了会被浏览器当成非用户触发而拒绝
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(function (text) {
        if (text) openPasteSheet(text, '已从剪贴板读到，确认后再插入，不会自动部署');
        else openPasteSheet('', '剪贴板是空的，在下面框里长按/输入法粘贴');
      }, function () {
        openPasteSheet('', '浏览器不让直接读剪贴板，在下面框里长按/输入法粘贴即可');
      });
    } else {
      openPasteSheet('', '在下面框里长按/输入法粘贴即可');
    }
  }

  /* ---------- 诊断面板 ---------- */
  function closeDiagPanel() {
    var p = document.getElementById(IDs.panel);
    if (p && p.parentNode) p.parentNode.removeChild(p);
  }

  function showDiagPanel() {
    if (document.getElementById(IDs.panel)) { closeDiagPanel(); return; }
    ensureStyle();

    var mask = document.createElement('div');
    mask.id = IDs.panel;
    mask.className = rootClass('wb-cf-mask');
    mask.addEventListener('click', function (e) { if (e.target === mask) closeDiagPanel(); });

    var sheet = document.createElement('div');
    sheet.className = 'wb-cf-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '诊断信息');

    var head = document.createElement('div');
    head.className = 'wb-cf-sheet-head';
    var titleBox = document.createElement('div');
    titleBox.className = 'wb-cf-sheet-title';
    var b1 = document.createElement('b');
    b1.textContent = '诊断信息';
    var s1 = document.createElement('small');
    s1.textContent = adapter.label + ' · 长按可选中文本，也可直接截图';
    titleBox.appendChild(b1);
    titleBox.appendChild(s1);
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'wb-cf-icon-btn';
    x.title = '关闭';
    x.setAttribute('aria-label', '关闭');
    x.innerHTML = ICONS.close;
    x.addEventListener('click', closeDiagPanel);
    head.appendChild(titleBox);
    head.appendChild(x);
    sheet.appendChild(head);

    var ta = document.createElement('textarea');
    ta.readOnly = true;
    ta.spellcheck = false;
    ta.value = topDiag();
    sheet.appendChild(ta);

    var foot = document.createElement('div');
    foot.className = 'wb-cf-sheet-foot';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-cf-text-btn';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', closeDiagPanel);
    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wb-cf-text-btn wb-cf-primary';
    copyBtn.textContent = '复制诊断';
    copyBtn.addEventListener('click', function () {
      writeClipboard(ta.value).then(function (ok) {
        if (ok) toast('已复制诊断文本', true);
        else toast('复制失败，请长按文本手动复制', false);
      });
    });
    foot.appendChild(closeBtn);
    foot.appendChild(copyBtn);
    sheet.appendChild(foot);

    mask.appendChild(sheet);
    document.body.appendChild(mask);

    sendToEditor('diagnose', function (res) {
      ta.value = topDiag().replace('等待编辑器 iframe 内诊断…', '') +
        (res.ok && res.diag ? res.diag : ('编辑器 iframe 诊断失败：' + (res.method || '无响应')));
    });
  }

  function topDiag() {
    var L = [];
    L.push('=== 编辑器助手 v' + VERSION + ' 诊断 ===');
    L.push('secureContext: ' + window.isSecureContext +
      ' / clipboard.readText: ' + !!(navigator.clipboard && navigator.clipboard.readText) +
      ' / writeText: ' + !!(navigator.clipboard && navigator.clipboard.writeText));
    L.push('站点适配器: ' + adapter.label);
    L.push('时间: ' + new Date().toLocaleString());
    L.push('顶层URL: ' + location.href.replace(/dash\.cloudflare\.com\/[^/]+\//, 'dash.cloudflare.com/***/'));
    var fs = document.querySelectorAll('iframe');
    L.push('顶层 iframe 数: ' + fs.length);
    for (var i = 0; i < fs.length; i++) {
      var fr = fs[i].getBoundingClientRect ? fs[i].getBoundingClientRect() : null;
      L.push('  iframe[' + i + '] src: ' + (fs[i].src || '(空)').split('?')[0].slice(0, 160) +
        ' / 尺寸: ' + (fr ? Math.round(fr.width) + 'x' + Math.round(fr.height) : '?') +
        ' / allow: ' + (fs[i].getAttribute('allow') || '(无)'));
    }
    L.push('等待编辑器 iframe 内诊断…');
    return L.join('\n');
  }

  /* ---------- 快捷导航：KV / D1 / R2 / DNS / 缓存 / API ----------
     账号 ID 从当前 URL 解析并记住；域名自动识别账号下已有 zone（同源接口，
     缓存 1 小时），也可手动填。默认新标签页打开，可在面板顶部关掉。 */
  var NAV_ACCOUNT_KEY = 'wb-cf-account';
  var NAV_DOMAIN_KEY = 'wb-cf-domain';
  var NAV_CUSTOM_KEY = 'wb-cf-nav-custom';
  var NAV_ZONES_KEY = 'wb-cf-zones';
  var NAV_NEWTAB_KEY = 'wb-cf-nav-newtab';
  var NAV_HIDE_DOMAIN_KEY = 'wb-cf-hide-domain';
  function domainHidden() { return lsGet(NAV_HIDE_DOMAIN_KEY) !== '0'; } // 默认脱敏
  function maskDomain(d) {
    var parts = String(d || '').split('.');
    return parts.map(function (p, i) {
      return i === parts.length - 1 ? p : (p.charAt(0) || '') + '•••';
    }).join('.');
  }
  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function currentAccountId() {
    var seg = location.pathname.split('/').filter(Boolean);
    if (seg[0] && /^[0-9a-f]{32}$/i.test(seg[0])) { lsSet(NAV_ACCOUNT_KEY, seg[0]); return seg[0]; }
    return lsGet(NAV_ACCOUNT_KEY);
  }
  function cleanDomain(v) {
    v = String(v || '').trim().toLowerCase()
      .replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : '';
  }
  function currentDomain() {
    var seg = location.pathname.split('/').filter(Boolean);
    var d = seg[1] ? cleanDomain(seg[1]) : '';
    if (d) { lsSet(NAV_DOMAIN_KEY, d); return d; }
    return lsGet(NAV_DOMAIN_KEY);
  }
  function customLinks() {
    try {
      var v = JSON.parse(lsGet(NAV_CUSTOM_KEY) || '[]');
      return Array.isArray(v) ? v.filter(function (x) { return x && x.name && x.url; }) : [];
    } catch (e) { return []; }
  }

  // 勾选「新标签页」= 新标签打开；不勾（默认）= 浮层嵌页，当前页不动。
  // 原来的本页跳转模式已取消（会丢未部署修改）。
  function navNewTab() { return lsGet(NAV_NEWTAB_KEY) === '1'; }
  var overlayEl = null, overlayFrame = null, overlayTitle = null;
  var overlayLoad = null, overlayHint = null, overlayUrl = '';
  var overlayNative = null, overlayList = null, overlaySearch = null;
  var overlayBackBtn = null, overlayFwdBtn = null;
  var overlayNewBtn = null, overlayForm = null;
  var nativeKind = '', nativeDomain = '', nativeItems = [];
  // 快捷导航内部导航栈：后退/前进/主页只作用于快捷界面内，不碰浏览器标签页
  var navStack = [{ type: 'panel' }], navIndex = 0;
  var topbarBackBtn = null, topbarFwdBtn = null;
  function navPush(state) {
    navStack = navStack.slice(0, navIndex + 1);
    navStack.push(state);
    navIndex = navStack.length - 1;
  }
  function navRender() {
    var st = navStack[navIndex];
    if (!st || st.type === 'panel') {
      if (overlayEl) overlayEl.classList.remove('wb-cf-show');
      showNavPanel(true);
    } else {
      openNative(st.kind, st.label, st.url, st.domain, false);
    }
    syncTopbar();
  }
  function navBack() { if (navIndex > 0) { navIndex--; navRender(); } }
  function navForward() {
    if (navIndex < navStack.length - 1) { navIndex++; navRender(); }
  }
  function navHome() {
    if (navStack[navIndex] && navStack[navIndex].type === 'panel') return;
    navPush({ type: 'panel' });
    navRender();
  }
  function containWheel(el) {
    el.addEventListener('wheel', function (e) {
      var node = e.target;
      while (node && node !== el) {
        if (node.scrollHeight > node.clientHeight) {
          var canDown = e.deltaY > 0 &&
            node.scrollTop + node.clientHeight < node.scrollHeight - 1;
          var canUp = e.deltaY < 0 && node.scrollTop > 0;
          if (canDown || canUp) return;
          break;
        }
        node = node.parentElement;
      }
      e.preventDefault();
      e.stopPropagation();
    }, { passive: false });
  }
  var topbarEl = null, topbarThemeBtn = null, topbarEyeBtn = null;
  var domainUiRefresh = null;
  var topbarTitle = null, topbarTitleText = null, topbarRefresh = null, topbarExternal = null;
  var topbarCheckLabel = null, topbarCheck = null;
  var overlayTitleText = '';
  function ensureTopbar() {
    if (topbarEl) return;
    ensureStyle();
    topbarEl = document.createElement('div');
    topbarEl.id = 'wb-cf-topbar';
    topbarEl.className = rootClass();
    function tbBtn(label, icon, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-cf-icon-btn';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.innerHTML = icon;
      b.addEventListener('click', fn);
      topbarEl.appendChild(b);
      return b;
    }
    topbarTitle = document.createElement('div');
    topbarTitle.className = 'wb-cf-topbar-title';
    var cloud = document.createElement('button');
    cloud.type = 'button';
    cloud.className = 'wb-cf-cloud';
    cloud.title = '回到 Cloudflare 主页';
    cloud.setAttribute('aria-label', '回到 Cloudflare 主页');
    cloud.innerHTML = '<svg viewBox="0 0 48 32" aria-hidden="true">' +
      '<path fill="#f6821f" d="M36.5 25.5H12a8 8 0 1 1 1.6-15.8A11 11 0 0 1 35 6.6a9.5 9.5 0 0 1 1.5 18.9z"/>' +
      '<path fill="#fbad41" d="M40.8 25.5h-8.2a7.5 7.5 0 0 1 4.9-13.9 8 8 0 0 1 3.3 13.9z"/></svg>';
    cloud.addEventListener('click', function () {
      var a = currentAccountId();
      location.href = 'https://dash.cloudflare.com/' + (a || '');
    });
    topbarTitle.appendChild(cloud);
    topbarTitleText = document.createElement('span');
    topbarTitleText.textContent = 'CF Buddy';
    topbarTitle.appendChild(topbarTitleText);
    topbarEl.appendChild(topbarTitle);
    topbarBackBtn = tbBtn('后退', ICONS.back, navBack);
    topbarFwdBtn = tbBtn('前进', ICONS.forward, navForward);
    tbBtn('主页', ICONS.home, navHome);
    var spacer = document.createElement('div');
    spacer.className = 'wb-cf-topbar-spacer';
    topbarEl.appendChild(spacer);
    topbarRefresh = tbBtn('刷新', ICONS.refresh, function () {
      if (nativeKind) { loadNative(); return; }
      if (overlayLoad) overlayLoad.classList.add('wb-cf-on');
      try { overlayFrame.contentWindow.location.reload(); }
      catch (e) { if (overlayFrame) overlayFrame.src = overlayUrl; }
    });
    topbarExternal = tbBtn('在新标签打开', ICONS.external, function () {
      var u = overlayUrl;
      if (!nativeKind && overlayFrame) {
        try { u = overlayFrame.contentWindow.location.href || u; } catch (e) {}
      }
      window.open(u, '_blank', 'noopener');
    });
    topbarCheckLabel = document.createElement('label');
    topbarCheckLabel.className = 'wb-cf-check';
    topbarCheckLabel.title = '勾选后在新标签打开；不勾在浮层原生列表打开，不影响当前页面';
    var checkText = document.createElement('span');
    checkText.textContent = '新标签页';
    topbarCheck = document.createElement('input');
    topbarCheck.type = 'checkbox';
    topbarCheck.setAttribute('aria-label', '新标签页打开');
    topbarCheck.addEventListener('change', function () {
      lsSet(NAV_NEWTAB_KEY, topbarCheck.checked ? '1' : '0');
    });
    topbarCheckLabel.appendChild(checkText);
    topbarCheckLabel.appendChild(topbarCheck);
    topbarEl.appendChild(topbarCheckLabel);
    topbarEyeBtn = tbBtn('显示域名', ICONS.eyeOff, function () {
      lsSet(NAV_HIDE_DOMAIN_KEY, domainHidden() ? '0' : '1');
      updateTopbarEye();
      if (domainUiRefresh) domainUiRefresh();
      if (overlayEl && overlayEl.classList.contains('wb-cf-show') &&
          nativeKind) loadNative();
    });
    topbarThemeBtn = tbBtn('主题切换', ICONS.themeAuto, function () {
      var p = themePref();
      var next = p === 'auto' ? 'light' : p === 'light' ? 'dark' : 'auto';
      try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
      applyTheme();
      updateTopbarTheme();
    });
    tbBtn('关闭', ICONS.close, function () {
      if (overlayEl && overlayEl.classList.contains('wb-cf-show')) closeOverlay(true);
      else closeNavPanel(true);
    });
    updateTopbarTheme();
    updateTopbarEye();
    document.body.appendChild(topbarEl);
  }
  function updateTopbarEye() {
    if (!topbarEyeBtn) return;
    var hidden = domainHidden();
    topbarEyeBtn.innerHTML = hidden ? ICONS.eyeOff : ICONS.eye;
    topbarEyeBtn.title = hidden ? '显示域名' : '隐藏域名（脱敏）';
    topbarEyeBtn.setAttribute('aria-label', hidden ? '显示域名' : '隐藏域名');
  }
  function updateTopbarTheme() {
    if (!topbarThemeBtn) return;
    var p = themePref();
    topbarThemeBtn.innerHTML = p === 'light' ? ICONS.sun :
      p === 'dark' ? ICONS.moon : ICONS.themeAuto;
    topbarThemeBtn.title = '外观：' + (p === 'light' ? '日间' : p === 'dark' ? '夜间' : '自动') +
      '（点击切换）';
  }
  function syncTopbar() {
    ensureTopbar();
    var overlayOpen = !!(overlayEl && overlayEl.classList.contains('wb-cf-show') &&
      !overlayEl.classList.contains('wb-cf-closing'));
    var panelEl = document.getElementById(IDs.navPanel);
    var panelSheet = panelEl && panelEl.querySelector('.wb-cf-nav-sheet');
    var panelOpen = !!panelSheet &&
      !panelSheet.classList.contains('wb-cf-closing');
    // 顶栏住在当前打开的 sheet 内部，跟随展开/折叠动画，永不脱开；
    // 折叠动画期间留在 closing 的 sheet 里一起滑出，移除后再隐藏
    var host = overlayOpen ? overlayEl :
      (panelSheet || (overlayEl &&
        overlayEl.classList.contains('wb-cf-closing') ? overlayEl : null));
    if (host) {
      if (topbarEl.parentNode !== host) host.appendChild(topbarEl);
      topbarEl.classList.add('wb-cf-on');
    } else {
      topbarEl.classList.remove('wb-cf-on');
      if (topbarEl.parentNode) document.body.appendChild(topbarEl);
    }
    // 主页与所有子页面共用同一条顶部：只换标题和右侧功能键
    topbarTitleText.textContent = overlayOpen ? (overlayTitleText || 'CF Buddy') : 'CF Buddy';
    topbarRefresh.style.display = overlayOpen ? '' : 'none';
    topbarExternal.style.display = overlayOpen ? '' : 'none';
    topbarCheckLabel.style.display = overlayOpen ? 'none' : '';
    topbarCheck.checked = navNewTab();
    topbarBackBtn.style.opacity = navIndex > 0 ? '' : '.35';
    topbarFwdBtn.style.opacity = navIndex < navStack.length - 1 ? '' : '.35';
  }
  function ensureOverlay() {
    if (overlayEl) return;
    ensureStyle();
    overlayEl = document.createElement('div');
    overlayEl.id = IDs.overlay;
    overlayEl.className = rootClass();
    containWheel(overlayEl);
    overlayLoad = document.createElement('div');
    overlayLoad.className = 'wb-cf-ov-load';
    overlayLoad.innerHTML = '<i></i>';
    overlayEl.appendChild(overlayLoad);
    overlayHint = document.createElement('div');
    overlayHint.className = 'wb-cf-ov-hint';
    overlayHint.textContent = '页面可能拒绝嵌套或需要重新登录，点右上角图标在新标签打开';
    overlayEl.appendChild(overlayHint);
    overlayNative = document.createElement('div');
    overlayNative.className = 'wb-cf-native';
    var nativeBar = document.createElement('div');
    nativeBar.className = 'wb-cf-native-bar';
    overlaySearch = document.createElement('input');
    overlaySearch.className = 'wb-cf-nav-input wb-cf-native-search';
    overlaySearch.placeholder = '搜索…';
    overlaySearch.setAttribute('aria-label', '搜索列表');
    overlaySearch.addEventListener('input', function () { renderNative(); });
    nativeBar.appendChild(overlaySearch);
    overlayNewBtn = document.createElement('button');
    overlayNewBtn.type = 'button';
    overlayNewBtn.className = 'wb-cf-native-new';
    overlayNewBtn.textContent = '新建';
    overlayNewBtn.addEventListener('click', function () {
      if (overlayForm.classList.contains('wb-cf-on')) {
        overlayForm.classList.remove('wb-cf-on');
      } else buildCreateForm();
    });
    nativeBar.appendChild(overlayNewBtn);
    overlayNative.appendChild(nativeBar);
    overlayForm = document.createElement('div');
    overlayForm.className = 'wb-cf-native-form';
    overlayNative.appendChild(overlayForm);
    overlayList = document.createElement('div');
    overlayList.className = 'wb-cf-native-list';
    overlayNative.appendChild(overlayList);
    overlayEl.appendChild(overlayNative);
    overlayFrame = document.createElement('iframe');
    overlayFrame.setAttribute('allow', 'clipboard-write');
    function frameState() {
      try {
        var href = overlayFrame.contentWindow.location.href;
        if (!href || href === 'about:blank') return 'blank';
        var path = overlayFrame.contentWindow.location.pathname
          .replace(/[0-9a-f]{32}/g, '***');
        var len = 0;
        try {
          len = (overlayFrame.contentDocument.body.innerHTML || '').length;
        } catch (e) {}
        return path + '（内容 ' + len + '）';
      } catch (e) { return 'cross-origin'; }
    }
    function checkFrame() {
      var st = frameState();
      if (st === 'blank' || st === 'cross-origin') {
        overlayHint.textContent = '页面可能拒绝嵌套或需要重新登录，点右上角图标在新标签打开（状态：' + st + '）';
        overlayHint.classList.add('wb-cf-on');
        return;
      }
      overlayHint.classList.remove('wb-cf-on');
      try {
        overlayUrl = overlayFrame.contentWindow.location.href;
        var t = overlayFrame.contentDocument.title;
        if (t) { overlayTitleText = t; syncTopbar(); }
      } catch (e) {}
    }
    overlayFrame.addEventListener('load', function () {
      overlayLoad.classList.remove('wb-cf-on');
      var st = frameState();
      if (st === 'blank' || st === 'cross-origin') {
        // 可能是初始 about:blank 的 load 事件，延迟复查避免误报
        setTimeout(checkFrame, 1500);
      } else checkFrame();
    });
    document.addEventListener('securitypolicyviolation', function (e) {
      if (e && /frame-ancestors/.test(e.violatedDirective || '')) {
        overlayHint.textContent = '控制台页面拒绝被嵌套（frame-ancestors），点右上角图标在新标签打开';
        overlayHint.classList.add('wb-cf-on');
        overlayLoad.classList.remove('wb-cf-on');
      }
    });
    // iframe 先设 src 再挂载，避免 about:blank 的 load 事件误报
    document.body.appendChild(overlayEl);
  }
  function openOverlay(url, label) {
    ensureOverlay();
    closeNavPanel();
    overlayTitleText = label || '快捷导航';
    overlayHint.classList.remove('wb-cf-on');
    if (overlayUrl !== url) {
      overlayUrl = url;
      overlayLoad.classList.add('wb-cf-on');
      overlayFrame.src = url;
    }
    if (!overlayFrame.parentNode) overlayEl.appendChild(overlayFrame);
    void overlayEl.offsetHeight; // 强制回流，让滑入动画生效
    overlayEl.classList.add('wb-cf-show');
  }
  function topbarLeave() { /* 顶栏在 sheet 内，随 sheet 一起滑出 */ }
  function closeOverlay(animate) {
    if (!overlayEl) return;
    if (animate && overlayEl.classList.contains('wb-cf-show')) {
      topbarLeave();
      overlayEl.classList.add('wb-cf-closing');
      setTimeout(function () {
        overlayEl.classList.remove('wb-cf-show');
        overlayEl.classList.remove('wb-cf-closing');
        syncTopbar();
      }, 340);
    } else {
      overlayEl.classList.remove('wb-cf-show');
      overlayEl.classList.remove('wb-cf-closing');
    }
    syncTopbar();
  }
  function dashGet(path) {
    return fetch('https://dash.cloudflare.com/api/v4' + path, {
      credentials: 'include', headers: dashHeaders(false)
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        if (r.ok && j && j.success) return j.result;
        var e0 = j && j.errors && j.errors[0];
        throw new Error(e0 ? e0.message + (e0.code ? '（' + e0.code + '）' : '') :
          'HTTP ' + r.status);
      });
    });
  }
  function shortDate(v) { return v ? String(v).slice(0, 10) : ''; }
  function relTime(v) {
    if (!v) return '';
    var t = Date.parse(v);
    if (!t) return shortDate(v);
    var diff = Date.now() - t;
    var min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + ' 小时前';
    var day = Math.floor(hr / 24);
    if (day < 30) return day + ' 天前';
    var mon = Math.floor(day / 30);
    if (mon < 12) return mon + ' 个月前';
    return Math.floor(mon / 12) + ' 年前';
  }
  function dashWrite(method, path, body, contentType) {
    return new Promise(function (resolve, reject) {
      getAtok(function (err, atok) {
        if (err) { reject(new Error('取 atok 失败：' + err.message)); return; }
        var headers = dashHeaders(!!body, atok);
        if (contentType) headers['content-type'] = contentType;
        fetch('https://dash.cloudflare.com/api/v4' + path, {
          method: method, credentials: 'include', headers: headers,
          body: body ? (contentType ? body : JSON.stringify(body)) : undefined
        }).then(function (r) {
          return r.json().catch(function () { return null; }).then(function (j) {
            if (r.ok && j && j.success) return resolve(j.result);
            var e0 = j && j.errors && j.errors[0];
            reject(new Error(e0 ? e0.message + (e0.code ? '（' + e0.code + '）' : '') :
              'HTTP ' + r.status));
          });
        }).catch(reject);
      });
    });
  }
  var CREATE_FIELDS = {
    workers: [
      { key: 'type', label: '类型', options: [['worker', 'Worker'], ['pages', 'Pages 项目']] },
      { key: 'name', label: '名称（小写字母/数字/连字符）' }],
    kv: [{ key: 'name', label: '命名空间名称' }],
    d1: [{ key: 'name', label: '数据库名称' }],
    r2: [{ key: 'name', label: '存储桶名称（小写字母/数字/连字符）' }],
    'tokens-account': [
      { key: 'name', label: '令牌名称' },
      { key: 'perm', label: '权限组', permgroup: true }],
    'tokens-user': [
      { key: 'name', label: '令牌名称' },
      { key: 'perm', label: '权限组', permgroup: true }],
    'cache-rules': [
      { key: 'desc', label: '规则名称' },
      { key: 'expr', label: '表达式，如 (http.host eq "example.com")' },
      { key: 'action', label: '动作', options: [
        ['set_cache_settings', '缓存所有内容'], ['set_cache_tags', '设置缓存标签']] }],
    security: [
      { key: 'desc', label: '规则名称' },
      { key: 'expr', label: '表达式，如 (ip.src.country eq "XX")' },
      { key: 'action', label: '动作', options: [
        ['block', '阻止'], ['managed_challenge', '托管质询'],
        ['js_challenge', 'JS 质询'], ['skip', '跳过']] }],
    ssl: [],
    'zone-overview': [],
    dns: [
      { key: 'type', label: '类型', options: [['A', 'A'], ['AAAA', 'AAAA'],
        ['CNAME', 'CNAME'], ['TXT', 'TXT'], ['MX', 'MX']] },
      { key: 'name', label: '名称（如 www 或 @）' },
      { key: 'content', label: '内容（IP / 目标域名 / 文本）' },
      { key: 'proxied', label: '代理（橙云）', checkbox: true }]
  };
  function buildCreateForm() {
    while (overlayForm.children.length) overlayForm.removeChild(overlayForm.children[0]);
    var fields = CREATE_FIELDS[nativeKind] || [];
    var inputs = {};
    fields.forEach(function (f) {
      var el;
      if (f.permgroup) {
        el = document.createElement('select');
        var loading = document.createElement('option');
        loading.value = '';
        loading.textContent = '权限组加载中…';
        el.appendChild(loading);
        var gpath = nativeKind === 'tokens-account' ?
          '/accounts/' + currentAccountId() + '/tokens/permission_groups' :
          '/user/tokens/permission_groups';
        dashGet(gpath).then(function (gs) {
          while (el.children.length) el.removeChild(el.children[0]);
          (gs || []).forEach(function (g) {
            var op = document.createElement('option');
            op.value = g.id;
            op.textContent = g.name;
            el.appendChild(op);
          });
          if (gs && gs.length) el.value = gs[0].id;
        }).catch(function (err) {
          loading.textContent = '权限组加载失败：' + err.message;
        });
      } else if (f.options) {
        el = document.createElement('select');
        f.options.forEach(function (o) {
          var op = document.createElement('option');
          op.value = o[0];
          op.textContent = o[1];
          el.appendChild(op);
        });
        el.value = f.options[0][0];
      } else if (f.checkbox) {
        var lab = document.createElement('label');
        lab.className = 'wb-cf-check';
        el = document.createElement('input');
        el.type = 'checkbox';
        el.checked = true;
        var sp = document.createElement('span');
        sp.textContent = f.label;
        lab.appendChild(el);
        lab.appendChild(sp);
        inputs[f.key] = el;
        overlayForm.appendChild(lab);
        return;
      } else {
        el = document.createElement('input');
        el.className = 'wb-cf-nav-input';
        el.placeholder = f.label;
      }
      el.setAttribute('aria-label', f.label);
      inputs[f.key] = el;
      overlayForm.appendChild(el);
    });
    var row = document.createElement('div');
    row.className = 'wb-cf-nav-row';
    row.style.marginTop = '2px';
    var submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'wb-cf-native-new';
    submit.style.flex = '1';
    submit.textContent = '创建';
    submit.addEventListener('click', function () {
      var values = {};
      fields.forEach(function (f) {
        values[f.key] = f.checkbox ? inputs[f.key].checked :
          String(inputs[f.key].value || '').trim();
      });
      submit.textContent = '创建中…';
      createNative(values).then(function (result) {
        overlayForm.classList.remove('wb-cf-on');
        if (result && result.value) {
          overlayHint.textContent = '令牌只显示一次，请立即保存：' + result.value;
          overlayHint.classList.add('wb-cf-on');
          try { navigator.clipboard.writeText(result.value); } catch (e) {}
          toast('令牌已创建并复制', true);
        } else toast('创建成功', true);
        var lp = loadNative();
        if (result && result.value && lp) lp.then(function () {
          overlayHint.textContent = '令牌只显示一次，请立即保存：' + result.value;
          overlayHint.classList.add('wb-cf-on');
        });
      }).catch(function (err) {
        submit.textContent = '创建';
        toast('创建失败：' + err.message, false);
      });
    });
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'wb-cf-text-btn';
    cancel.textContent = '取消';
    cancel.addEventListener('click', function () {
      overlayForm.classList.remove('wb-cf-on');
    });
    row.appendChild(submit);
    row.appendChild(cancel);
    overlayForm.appendChild(row);
    overlayForm.classList.add('wb-cf-on');
  }
  function createNative(v) {
    var account = currentAccountId();
    if (nativeKind === 'workers') {
      if (!v.name) return Promise.reject(new Error('名称不能为空'));
      if (v.type === 'pages') {
        return dashWrite('POST', '/accounts/' + account + '/pages/projects',
          { name: v.name, production_branch: 'main' });
      }
      return dashWrite('PUT', '/accounts/' + account + '/workers/scripts/' +
        encodeURIComponent(v.name),
        "addEventListener('fetch',function(e){e.respondWith(new Response('Hello from " +
          v.name + "'))});",
        'application/javascript');
    }
    if (nativeKind === 'kv') {
      if (!v.name) return Promise.reject(new Error('名称不能为空'));
      return dashWrite('POST', '/accounts/' + account + '/storage/kv/namespaces',
        { title: v.name });
    }
    if (nativeKind === 'd1') {
      if (!v.name) return Promise.reject(new Error('名称不能为空'));
      return dashWrite('POST', '/accounts/' + account + '/d1/database', { name: v.name });
    }
    if (nativeKind === 'r2') {
      if (!v.name) return Promise.reject(new Error('名称不能为空'));
      return dashWrite('POST', '/accounts/' + account + '/r2/buckets', { name: v.name });
    }
    if (nativeKind === 'tokens-account' || nativeKind === 'tokens-user') {
      if (!v.name) return Promise.reject(new Error('名称不能为空'));
      if (!v.perm) return Promise.reject(new Error('权限组还没加载完'));
      var resources = {};
      resources['com.cloudflare.api.account.' + account] = '*';
      var body = { name: v.name, policies: [{ effect: 'allow',
        resources: resources, permission_groups: [{ id: v.perm }] }] };
      return dashWrite('POST', nativeKind === 'tokens-account' ?
        '/accounts/' + account + '/tokens' : '/user/tokens', body);
    }
    if (nativeKind === 'cache-rules' || nativeKind === 'security') {
      if (!v.expr) return Promise.reject(new Error('表达式不能为空'));
      var phase = nativeKind === 'cache-rules' ?
        'http_request_cache_settings' : 'http_request_firewall_custom';
      return resolveZoneId(account, nativeDomain).then(function (zoneId) {
        return updateRuleset(zoneId, phase, function (list) {
          var rule = { description: v.desc || '', expression: v.expr,
                       action: v.action };
          if (nativeKind === 'cache-rules' &&
              v.action === 'set_cache_settings') {
            rule.action_parameters = { cache: true };
          }
          list.push(rule);
          return list;
        });
      });
    }
    if (nativeKind === 'dns') {
      if (!v.name || !v.content) return Promise.reject(new Error('名称和内容不能为空'));
      return dashGet('/zones?name=' + encodeURIComponent(nativeDomain) +
        '&account.id=' + encodeURIComponent(account)).then(function (zs) {
        var z = (zs || [])[0];
        if (!z) throw new Error('未找到该域名对应的 zone');
        return dashWrite('POST', '/zones/' + z.id + '/dns_records', {
          type: v.type, name: v.name, content: v.content,
          proxied: (v.type === 'A' || v.type === 'AAAA' || v.type === 'CNAME') &&
            !!v.proxied, ttl: 1
        });
      });
    }
    return Promise.reject(new Error('未知类型'));
  }
  function resolveZoneId(account, domain) {
    return dashGet('/zones?name=' + encodeURIComponent(domain) +
      '&account.id=' + encodeURIComponent(account)).then(function (zs) {
      var z = (zs || [])[0];
      if (!z) throw new Error('未找到该域名对应的 zone');
      return z.id;
    });
  }
  function updateRuleset(zoneId, phase, mutate) {
    return dashGet('/zones/' + zoneId + '/rulesets/phases/' + phase +
      '/entrypoint').catch(function () { return null; })
      .then(function (rs) {
        var rules = mutate(((rs && rs.rules) || []).slice());
        if (rs && rs.id) {
          return dashWrite('PUT', '/zones/' + zoneId + '/rulesets/' + rs.id,
            { rules: rules });
        }
        return dashWrite('POST', '/zones/' + zoneId + '/rulesets', {
          name: 'default', kind: 'zone', phase: phase, rules: rules
        });
      });
  }
  function loadNativeItems(kind, account, domain) {
    var base = 'https://dash.cloudflare.com/' + account;
    if (kind === 'workers') {
      return Promise.all([
        dashGet('/accounts/' + account + '/workers/scripts'),
        dashGet('/accounts/' + account + '/pages/projects').catch(function () { return []; }),
        dashGet('/accounts/' + account + '/workers/domains').catch(function () { return []; }),
        dashGet('/accounts/' + account + '/workers/routes').catch(function () { return []; })
      ]).then(function (rs) {
        var hosts = {};
        (rs[2] || []).forEach(function (d) {
          if (d.service && d.hostname) {
            (hosts[d.service] = hosts[d.service] || []).push(d.hostname);
          }
        });
        (rs[3] || []).forEach(function (r) {
          if (r.script && r.pattern) {
            var h = String(r.pattern).replace(/\/\*$/, '');
            var list = hosts[r.script] = hosts[r.script] || [];
            if (list.indexOf(h) === -1) list.push(h);
          }
        });
        function shownHosts(name) {
          var list = hosts[name] || [];
          if (!list.length) return '—';
          var first = domainHidden() ? maskDomain(list[0]) : list[0];
          return list.length > 1 ?
            first + ' + ' + (list.length - 1) + ' 个其他路由' : first;
        }
        var items = (rs[0] || []).map(function (w) {
          return { title: w.id,
                   sub: shownHosts(w.id),
                   icon: 'worker',
                   ts: Date.parse(w.modified_on) || 0,
                   meta: relTime(w.modified_on),
                   url: base + '/workers/services/edit/' + w.id + '/production',
                   delPath: '/accounts/' + account + '/workers/scripts/' +
                     encodeURIComponent(w.id) };
        });
        (rs[1] || []).forEach(function (p) {
          items.push({ title: p.name,
            sub: p.subdomain ?
              (domainHidden() ? maskDomain(p.subdomain) : p.subdomain) : '—',
            icon: 'pages',
            ts: Date.parse(p.latest_deployment &&
              p.latest_deployment.created_on) || 0,
            meta: relTime(p.latest_deployment &&
              p.latest_deployment.created_on),
            sub2: pagesSub2(p),
            url: base + '/pages/view/' + p.name,
            delPath: '/accounts/' + account + '/pages/projects/' +
              encodeURIComponent(p.name) });
        });
        function pagesSub2(p) {
          var cfg = p.source && p.source.config;
          var dep = p.latest_deployment;
          var msg = dep && dep.deployment_trigger && dep.deployment_trigger.metadata &&
            dep.deployment_trigger.metadata.commit_message;
          if (cfg && cfg.repo_name) {
            var owner = cfg.owner || '';
            if (domainHidden() && owner) owner = owner.charAt(0) + '•••';
            return (owner ? owner + '/' : '') + cfg.repo_name +
              (msg ? ' · ' + msg : '');
          }
          return msg || '无 Git 连接';
        }
        items.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
        return items;
      });
    }
    if (kind === 'kv') {
      return dashGet('/accounts/' + account + '/storage/kv/namespaces?per_page=100')
        .then(function (rs) {
          return (rs || []).map(function (n) {
            return { title: n.title, sub: 'KV 命名空间 · ' + String(n.id).slice(0, 8) + '…',
                     url: base + '/workers/kv/namespaces/' + n.id,
                     delPath: '/accounts/' + account + '/storage/kv/namespaces/' + n.id };
          });
        });
    }
    if (kind === 'd1') {
      return dashGet('/accounts/' + account + '/d1/database?per_page=100')
        .then(function (rs) {
          return (rs || []).map(function (d) {
            return { title: d.name, sub: 'D1 数据库 · ' + shortDate(d.created_at),
                     url: base + '/workers/d1/databases/' + d.uuid,
                     delPath: '/accounts/' + account + '/d1/database/' + d.uuid };
          });
        });
    }
    if (kind === 'r2') {
      return dashGet('/accounts/' + account + '/r2/buckets').then(function (rs) {
        return ((rs && rs.buckets) || []).map(function (b) {
          return { title: b.name, sub: 'R2 存储桶 · ' + shortDate(b.creation_date),
                   url: base + '/r2/default/buckets/' + b.name,
                   delPath: '/accounts/' + account + '/r2/buckets/' +
                     encodeURIComponent(b.name) };
        });
      });
    }
    if (kind === 'dns') {
      return dashGet('/zones?name=' + encodeURIComponent(domain) +
        '&account.id=' + encodeURIComponent(account)).then(function (zs) {
        var z = (zs || [])[0];
        if (!z) throw new Error('未找到该域名对应的 zone');
        return dashGet('/zones/' + z.id + '/dns_records?per_page=100')
          .then(function (rs) { return { zoneId: z.id, records: rs || [] }; });
      }).then(function (out) {
        return out.records.map(function (r) {
          var title = r.name;
          if (domainHidden()) title = maskDomain(title);
          return { title: title,
            sub: r.type + ' · ' + (r.content || '') + (r.proxied ? ' · 已代理' : ''),
            url: base + '/' + domain + '/dns/records',
            delPath: '/zones/' + out.zoneId + '/dns_records/' + r.id };
        });
      });
    }
    if (kind === 'tokens-account' || kind === 'tokens-user') {
      var path = kind === 'tokens-account' ?
        '/accounts/' + account + '/tokens' : '/user/tokens';
      return dashGet(path).then(function (rs) {
        return (rs || []).map(function (tk) {
          return { title: tk.name,
            sub: (tk.status || '') + ' · 创建 ' + shortDate(tk.issued_on) +
              (tk.expires_on ? ' · 到期 ' + shortDate(tk.expires_on) : ''),
            url: kind === 'tokens-account' ? base + '/api-tokens' :
              'https://dash.cloudflare.com/profile/api-tokens',
            delPath: path + '/' + tk.id };
        });
      });
    }
    if (kind === 'cache-rules' || kind === 'security' ||
        kind === 'ssl' || kind === 'zone-overview') {
      return resolveZoneId(account, domain).then(function (zoneId) {
        if (kind === 'zone-overview') {
          return dashGet('/zones/' + zoneId).then(function (z) {
            var rows = [
              ['域名', domainHidden() ? maskDomain(z.name) : z.name],
              ['状态', z.status],
              ['套餐', z.plan && z.plan.name],
              ['创建时间', shortDate(z.created_on)],
              ['激活时间', shortDate(z.activated_on)],
              ['名称服务器', (z.name_servers || []).join('、')],
              ['原始注册商', z.original_registrar],
              ['Zone ID', String(z.id).slice(0, 8) + '…']
            ];
            return rows.filter(function (r) { return r[1]; }).map(function (r) {
              return { title: r[0], sub: String(r[1]),
                       url: base + '/' + domain };
            });
          });
        }
        if (kind === 'ssl') {
          var defs = [
            ['ssl', 'SSL 模式', [['off', '关闭'], ['flexible', '灵活'],
              ['full', '完全'], ['strict', '完全（严格）']]],
            ['min_tls_version', '最低 TLS 版本', [['1.0', 'TLS 1.0'],
              ['1.1', 'TLS 1.1'], ['1.2', 'TLS 1.2'], ['1.3', 'TLS 1.3']]],
            ['always_use_https', '始终使用 HTTPS', [['on', '开'], ['off', '关']]],
            ['automatic_https_rewrites', '自动 HTTPS 重写',
              [['on', '开'], ['off', '关']]],
            ['tls_1_3', 'TLS 1.3', [['on', '开'], ['off', '关'],
              ['zrt', '0-RTT']]]
          ];
          return Promise.all(defs.map(function (d) {
            return dashGet('/zones/' + zoneId + '/settings/' + d[0])
              .catch(function () { return null; });
          })).then(function (rs) {
            return defs.map(function (d, i) {
              var cur = rs[i] && rs[i].value;
              return { title: d[1], sub: '当前：' + (cur || '未知'),
                url: base + '/' + domain + '/ssl-tls',
                select: { options: d[2], value: cur,
                  path: '/zones/' + zoneId + '/settings/' + d[0] } };
            });
          });
        }
        var phase = kind === 'cache-rules' ?
          'http_request_cache_settings' : 'http_request_firewall_custom';
        return dashGet('/zones/' + zoneId + '/rulesets/phases/' + phase +
          '/entrypoint').catch(function () { return null; })
          .then(function (rs) {
            var rules = (rs && rs.rules) || [];
            if (!rules.length) {
              return [{ title: '暂无规则', sub: '点右上新建添加',
                        url: base + '/' + domain }];
            }
            return rules.map(function (r) {
              return { title: r.description || r.expression,
                sub: r.action + ' · ' + r.expression,
                url: base + '/' + domain,
                delAction: function () {
                  return updateRuleset(zoneId, phase, function (list) {
                    return list.filter(function (x) { return x.id !== r.id; });
                  });
                } };
            });
          });
      });
    }
    return Promise.reject(new Error('未知列表'));
  }
  function renderNative() {
    while (overlayList.children.length) overlayList.removeChild(overlayList.children[0]);
    var q = (overlaySearch.value || '').toLowerCase();
    var items = nativeItems.filter(function (it) {
      return !q || (it.title + ' ' + it.sub).toLowerCase().indexOf(q) !== -1;
    });
    if (!items.length) {
      var empty = document.createElement('div');
      empty.className = 'wb-cf-native-empty';
      empty.textContent = nativeItems.length ? '没有匹配项' : '暂无数据';
      overlayList.appendChild(empty);
      return;
    }
    items.forEach(function (it) {
      var rowEl = document.createElement('div');
      rowEl.className = 'wb-cf-native-row';
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-cf-native-item';
      var t = document.createElement('b');
      t.textContent = it.title;
      var sm = document.createElement('small');
      sm.textContent = it.sub;
      b.appendChild(t);
      b.appendChild(sm);
      if (it.sub2) {
        var sm2 = document.createElement('small');
        sm2.textContent = it.sub2;
        b.appendChild(sm2);
      }
      if (it.icon) {
        b.classList.add('wb-cf-has-icon');
        var ic = document.createElement('span');
        ic.className = 'wb-cf-native-icon';
        ic.innerHTML = it.icon === 'pages' ?
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2z"/></svg>' :
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="m3 13 9 5 9-5"/></svg>';
        b.appendChild(ic);
      }
      if (it.meta) {
        var meta = document.createElement('span');
        meta.className = 'wb-cf-native-meta';
        meta.textContent = it.meta;
        b.appendChild(meta);
      }
      b.addEventListener('click', function () {
        window.open(it.url, '_blank', 'noopener');
      });
      rowEl.appendChild(b);
      if (it.select) {
        var sel = document.createElement('select');
        sel.className = 'wb-cf-native-del';
        sel.style.color = 'var(--fg)';
        it.select.options.forEach(function (o) {
          var op = document.createElement('option');
          op.value = o[0];
          op.textContent = o[1];
          sel.appendChild(op);
        });
        sel.value = it.select.value;
        sel.addEventListener('click', function (e) { e.stopPropagation(); });
        sel.addEventListener('change', function () {
          dashWrite('PATCH', it.select.path, { value: sel.value })
            .then(function () { toast('设置已更新', true); loadNative(); })
            .catch(function (err) {
              toast('更新失败：' + err.message, false); loadNative();
            });
        });
        rowEl.appendChild(sel);
      }
      if (it.delPath || it.delAction) {
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'wb-cf-native-del';
        del.textContent = '删除';
        del.setAttribute('aria-label', '删除 ' + it.title);
        var armed = false, armTimer = null;
        del.addEventListener('click', function () {
          if (!armed) {
            armed = true;
            del.textContent = '确认？';
            del.classList.add('wb-cf-confirm');
            armTimer = setTimeout(function () {
              armed = false;
              del.textContent = '删除';
              del.classList.remove('wb-cf-confirm');
            }, 3000);
            return;
          }
          clearTimeout(armTimer);
          del.textContent = '删除中…';
          (it.delAction ? it.delAction() :
            dashWrite('DELETE', it.delPath)).then(function () {
            toast('已删除 ' + it.title, true);
            loadNative();
          }).catch(function (err) {
            armed = false;
            del.textContent = '删除';
            del.classList.remove('wb-cf-confirm');
            toast('删除失败：' + err.message, false);
          });
        });
        rowEl.appendChild(del);
      }
      overlayList.appendChild(rowEl);
    });
  }
  function loadNative() {
    overlayLoad.classList.add('wb-cf-on');
    overlayHint.classList.remove('wb-cf-on');
    return loadNativeItems(nativeKind, currentAccountId(), nativeDomain)
      .then(function (items) {
        overlayLoad.classList.remove('wb-cf-on');
        nativeItems = items;
        renderNative();
      }).catch(function (err) {
        overlayLoad.classList.remove('wb-cf-on');
        nativeItems = [];
        renderNative();
        overlayHint.textContent = '列表加载失败：' + err.message +
          '，点右上角图标在新标签打开';
        overlayHint.classList.add('wb-cf-on');
      });
  }
  function openNative(kind, label, sectionUrl, domain, push) {
    if (push !== false) {
      navPush({ type: 'native', kind: kind, label: label,
                url: sectionUrl, domain: domain || '' });
    }
    ensureOverlay();
    closeNavPanel();
    nativeKind = kind;
    nativeDomain = domain || '';
    nativeItems = [];
    overlayUrl = sectionUrl;
    overlayTitleText = label || '快捷导航';
    overlaySearch.value = '';
    overlayForm.classList.remove('wb-cf-on');
    overlayNewBtn.style.display =
      (CREATE_FIELDS[kind] && CREATE_FIELDS[kind].length) ? '' : 'none';
    overlaySearch.style.display =
      (kind === 'ssl' || kind === 'zone-overview') ? 'none' : '';
    overlayNative.classList.add('wb-cf-on');
    if (overlayFrame.parentNode) overlayFrame.parentNode.removeChild(overlayFrame);
    renderNative();
    void overlayEl.offsetHeight;
    overlayEl.classList.add('wb-cf-show');
    syncTopbar();
    loadNative();
  }
  function nativeKindFor(url) {
    if (url === 'https://dash.cloudflare.com/profile/api-tokens') {
      return { kind: 'tokens-user' };
    }
    var m = url.match(/^https:\/\/dash\.cloudflare\.com\/[0-9a-f]{32}(\/.*)?$/i);
    if (!m) return null;
    var p = m[1] || '';
    if (p === '/workers-and-pages') return { kind: 'workers' };
    if (p === '/workers/kv/namespaces') return { kind: 'kv' };
    if (p === '/workers/d1') return { kind: 'd1' };
    if (p === '/r2') return { kind: 'r2' };
    if (p === '/api-tokens') return { kind: 'tokens-account' };
    var dm = p.match(/^\/([^/]+)\/dns\/records$/);
    if (dm) return { kind: 'dns', domain: dm[1] };
    var zm = p.match(/^\/([^/]+)(?:\/(.+))?$/);
    if (zm) {
      var sub = zm[2] || '';
      if (sub === 'caching/cache-rules') return { kind: 'cache-rules', domain: zm[1] };
      if (sub === 'ssl-tls') return { kind: 'ssl', domain: zm[1] };
      if (sub === 'security') return { kind: 'security', domain: zm[1] };
      if (sub === '') return { kind: 'zone-overview', domain: zm[1] };
    }
    return null;
  }
  function openNavUrl(url, label) {
    // dash 嵌套已被真机证伪（浮层里跳登录 cross-origin），改原生 API 列表；
    // 没有原生列表的页面直接新标签打开。
    var nk = navNewTab() ? null : nativeKindFor(url);
    if (nk) openNative(nk.kind, label, url, nk.domain);
    else window.open(url, '_blank', 'noopener');
  }
  function dashHeaders(json, atok) {
    var h = { accept: 'application/json', 'x-cross-site-security': 'dash' };
    if (json) h['content-type'] = 'application/json';
    if (atok) h['x-atok'] = atok;
    return h;
  }
  // 写操作需要 CSRF 头 X-Atok（不在 localStorage 里）：
  // 从控制台 bootstrap 接口现取，取不到再退回 localStorage 猜测。
  function getAtok(cb) {
    fetch('https://dash.cloudflare.com/api/v4/system/bootstrap', {
      credentials: 'include', headers: dashHeaders(false)
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var atok = j && j.result && j.result.data && j.result.data.atok;
      if (!atok) throw new Error('bootstrap 无 atok');
      cb(null, atok);
    }).catch(function (err) {
      var fallback = null;
      try { fallback = localStorage.getItem('atok'); } catch (e) {}
      if (fallback) cb(null, fallback);
      else cb(err);
    });
  }
  function cachedZones(account) {
    try {
      var v = JSON.parse(lsGet(NAV_ZONES_KEY) || 'null');
      if (!v || v.account !== account) return null;
      if (Array.isArray(v.zones)) return v;
      if (Array.isArray(v.domains)) {
        return { account: account, ts: v.ts,
                 zones: v.domains.map(function (d) { return { name: d, id: '' }; }) };
      }
    } catch (e) {}
    return null;
  }
  // 自动识别账号下已有域名：走控制台同源接口（登录态 cookie，不需要 API token），
  // 只在打开面板时查一次并缓存 1 小时，避免频繁请求触发限流。
  function discoverZones(account, force, cb) {
    var cache = cachedZones(account);
    if (!force && cache && Date.now() - cache.ts < 3600000) {
      cb(null, cache.zones, true);
      return;
    }
    var url = 'https://dash.cloudflare.com/api/v4/zones?per_page=100' +
      (account ? '&account.id=' + encodeURIComponent(account) : '');
    fetch(url, { credentials: 'include', headers: dashHeaders(false) }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var zones = ((j && j.result) || [])
        .map(function (z) { return { name: cleanDomain(z && z.name), id: (z && z.id) || '' }; })
        .filter(function (z) { return z.name; });
      lsSet(NAV_ZONES_KEY, JSON.stringify(
        { account: account, ts: Date.now(), zones: zones }));
      cb(null, zones, false);
    }).catch(function (err) {
      cb(err, cache ? cache.zones : [], !!cache);
    });
  }
  // 直接清除缓存（不跳转）：同源接口 POST purge_cache，登录态 cookie 即可。
  function purgeZoneCache(account, domain, zones, cb) {
    function doPurge(zoneId) {
      getAtok(function (atokErr, atok) {
        if (atokErr) { cb(new Error('取 atok 失败：' + atokErr.message)); return; }
        fetch('https://dash.cloudflare.com/api/v4/zones/' + zoneId + '/purge_cache', {
          method: 'POST', credentials: 'include', headers: dashHeaders(true, atok),
          body: JSON.stringify({ purge_everything: true })
        }).then(function (r) {
          return r.json().catch(function () { return null; }).then(function (j) {
            if (r.ok && j && j.success) return cb(null);
            var e0 = j && j.errors && j.errors[0];
            var msg = e0 ? (e0.message + (e0.code ? '（' + e0.code + '）' : '')) :
              ('HTTP ' + r.status);
            cb(new Error(msg));
          });
        }).catch(cb);
      });
    }
    var hit = (zones || []).filter(function (z) { return z.name === domain && z.id; })[0];
    if (hit) { doPurge(hit.id); return; }
    var url = 'https://dash.cloudflare.com/api/v4/zones?name=' +
      encodeURIComponent(domain) +
      (account ? '&account.id=' + encodeURIComponent(account) : '');
    fetch(url, { credentials: 'include', headers: dashHeaders(false) })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (j) {
        var z = ((j && j.result) || [])[0];
        if (!z || !z.id) throw new Error('未找到该域名对应的 zone');
        doPurge(z.id);
      }).catch(cb);
  }
  // 兜底：从当前页链接里刮 zone 域名（某些页面侧栏/面包屑带 zone 链接）
  function scrapePageDomains() {
    var found = [];
    try {
      var links = document.querySelectorAll('a[href]');
      for (var i = 0; i < links.length; i++) {
        var href = links[i].getAttribute('href') || '';
        var m = href.match(/\/[0-9a-f]{32}\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/|$)/i);
        if (m) {
          var d = cleanDomain(m[1]);
          if (d && found.indexOf(d) === -1) found.push(d);
        }
      }
    } catch (e) {}
    return found;
  }

  function closeNavPanel(animate) {
    var p = document.getElementById(IDs.navPanel);
    if (p && animate) {
      topbarLeave();
      var sheet = p.querySelector('.wb-cf-nav-sheet');
      if (sheet) sheet.classList.add('wb-cf-closing');
      setTimeout(function () {
        if (p.parentNode) p.parentNode.removeChild(p);
        if (topbarEl) syncTopbar();
      }, 340);
    } else if (p && p.parentNode) p.parentNode.removeChild(p);
    if (topbarEl) syncTopbar();
  }

  function showNavPanel(force) {
    if (document.getElementById(IDs.navPanel)) {
      if (!force) closeNavPanel(true);
      return;
    }
    if (!force) { navStack = [{ type: 'panel' }]; navIndex = 0; }
    ensureStyle();
    var account = currentAccountId();
    var base = 'https://dash.cloudflare.com/';

    var mask = document.createElement('div');
    mask.id = IDs.navPanel;
    mask.className = rootClass('wb-cf-mask wb-cf-nav-mask');

    var sheet = document.createElement('div');
    sheet.className = 'wb-cf-sheet wb-cf-nav-sheet' + (force ? ' wb-cf-no-anim' : '');
    containWheel(sheet);
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '快捷导航');

    var body = document.createElement('div');
    body.className = 'wb-cf-nav-body';
    sheet.appendChild(body);

    var status = document.createElement('div');
    status.className = 'wb-cf-sheet-status';

    function group(title) {
      var g = document.createElement('div');
      g.className = 'wb-cf-nav-group';
      g.textContent = title;
      body.appendChild(g);
      var grid = document.createElement('div');
      grid.className = 'wb-cf-nav-grid';
      body.appendChild(grid);
      return grid;
    }
    function hint(msg) {
      status.textContent = msg;
      status.className = 'wb-cf-sheet-status wb-cf-bad';
      toast(msg, false);
    }
    function navBtn(grid, label, getUrl, hintMsg) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-cf-nav-btn';
      b.textContent = label;
      b.addEventListener('click', function () {
        var url = typeof getUrl === 'function' ? getUrl() : getUrl;
        if (!url) { hint(hintMsg || '先填下面的域名'); return; }
        openNavUrl(url, label);
      });
      grid.appendChild(b);
      return b;
    }

    var accountGrid = group('账号级');
    [['Workers / Pages', 'workers-and-pages'],
     ['KV 命名空间', 'workers/kv/namespaces'],
     ['D1 数据库', 'workers/d1'],
     ['R2 存储桶', 'r2'],
     ['API 令牌（账号）', 'api-tokens']].forEach(function (it) {
      navBtn(accountGrid, it[0], function () {
        return account ? base + account + (it[1] ? '/' + it[1] : '') : '';
      }, '未识别账号 ID：先打开任意账号页面再试');
    });
    navBtn(accountGrid, 'API 令牌（个人）', base + 'profile/api-tokens');

    var zoneHead = document.createElement('div');
    zoneHead.className = 'wb-cf-nav-group';
    zoneHead.textContent = '域名级（自动识别账号下域名）';
    body.appendChild(zoneHead);
    var zoneStatus = document.createElement('div');
    zoneStatus.className = 'wb-cf-nav-zone-status';
    zoneStatus.textContent = '正在识别域名…';
    body.appendChild(zoneStatus);
    var chips = document.createElement('div');
    chips.className = 'wb-cf-nav-chips';
    body.appendChild(chips);
    var domainInput = document.createElement('input');
    domainInput.type = 'text';
    domainInput.className = 'wb-cf-nav-input';
    domainInput.placeholder = '或手动填域名，如 example.com';
    domainInput.value = currentDomain();
    domainInput.setAttribute('aria-label', '域名');
    domainInput.addEventListener('input', function () {
      var d = cleanDomain(domainInput.value);
      if (d) lsSet(NAV_DOMAIN_KEY, d);
    });
    var domainRow = document.createElement('div');
    domainRow.className = 'wb-cf-nav-row';
    domainRow.style.marginTop = '0';
    domainInput.style.flex = '1';
    domainInput.style.minWidth = '0';
    domainInput.style.width = 'auto';
    var lastDomains = [];
    var lastZones = [];
    function updateEye() {
      domainInput.type = domainHidden() ? 'password' : 'text';
    }
    domainUiRefresh = function () {
      updateEye();
      renderChips(lastDomains);
    };
    updateEye();
    domainRow.appendChild(domainInput);
    body.appendChild(domainRow);
    var refreshRow = document.createElement('div');
    refreshRow.className = 'wb-cf-nav-row';
    var refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'wb-cf-text-btn';
    refreshBtn.textContent = '重新识别域名';
    refreshRow.appendChild(refreshBtn);
    body.appendChild(refreshRow);

    function renderChips(domains) {
      lastDomains = domains;
      while (chips.children.length) chips.removeChild(chips.children[0]);
      domains.slice(0, 30).forEach(function (d) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'wb-cf-nav-chip' +
          (cleanDomain(domainInput.value) === d ? ' wb-cf-on' : '');
        chip.textContent = domainHidden() ? maskDomain(d) : d;
        chip.title = domainHidden() ? '' : d;
        chip.addEventListener('click', function () {
          domainInput.value = d;
          lsSet(NAV_DOMAIN_KEY, d);
          renderChips(domains);
        });
        chips.appendChild(chip);
      });
    }
    function applyDomains(domains, msg) {
      var merged = domains.slice();
      scrapePageDomains().forEach(function (d) {
        if (merged.indexOf(d) === -1) merged.push(d);
      });
      if (!cleanDomain(domainInput.value) && merged.length) {
        // 未选域名时自动选第一个（chip 高亮显示选的哪个，点 chip 可切换），
        // 否则域名级按钮点了像没反应
        domainInput.value = merged[0];
        lsSet(NAV_DOMAIN_KEY, merged[0]);
      }
      renderChips(merged);
      zoneStatus.textContent = msg.replace('{n}', String(merged.length));
    }
    function runDiscovery(force) {
      zoneStatus.textContent = '正在识别域名…';
      discoverZones(account, force, function (err, zones, fromCache) {
        lastZones = zones;
        var domains = zones.map(function (z) { return z.name; });
        if (err && !domains.length && !scrapePageDomains().length) {
          applyDomains(domains,
            '自动识别失败（' + err.message + '），可手动填域名；把这行发我可继续修');
        } else {
          applyDomains(domains, '已识别 {n} 个域名' +
            (fromCache ? '（缓存）' : '') + '，点选后用下面按钮');
        }
      });
    }
    refreshBtn.addEventListener('click', function () { runDiscovery(true); });
    runDiscovery(false);
    var zoneGrid = document.createElement('div');
    zoneGrid.className = 'wb-cf-nav-grid';
    zoneGrid.style.marginTop = '8px';
    body.appendChild(zoneGrid);
    function selectedDomain() {
      var d = cleanDomain(domainInput.value);
      if (!d && lastDomains.length) {
        d = lastDomains[0];
        domainInput.value = d;
        lsSet(NAV_DOMAIN_KEY, d);
        renderChips(lastDomains);
      }
      return d;
    }
    navBtn(zoneGrid, 'DNS 记录', function () {
      var d = selectedDomain();
      return account && d ? base + account + '/' + d + '/dns/records' : '';
    }, account ? '先选或填上面的域名' : '未识别账号 ID：先打开任意账号页面再试');
    // 清理缓存：点击直接清全部缓存，不跳转
    var purgeBusy = false;
    var purgeBtn = document.createElement('button');
    purgeBtn.type = 'button';
    purgeBtn.className = 'wb-cf-nav-btn';
    purgeBtn.textContent = '清理缓存';
    purgeBtn.addEventListener('click', function () {
      if (purgeBusy) return;
      var d = selectedDomain();
      if (!d) { hint('先选或填上面的域名'); return; }
      purgeBusy = true;
      purgeBtn.textContent = '清除中…';
      purgeBtn.style.opacity = '.55';
      purgeZoneCache(account, d, lastZones, function (err) {
        purgeBusy = false;
        purgeBtn.textContent = '清理缓存';
        purgeBtn.style.opacity = '';
        var shown = domainHidden() ? maskDomain(d) : d;
        if (err) {
          hint('清除缓存失败：' + err.message);
          toast('清除缓存失败：' + err.message, false);
        } else {
          status.textContent = '已清除 ' + shown + ' 全部缓存';
          status.className = 'wb-cf-sheet-status';
          toast('已清除 ' + shown + ' 全部缓存', true);
        }
      });
    });
    zoneGrid.appendChild(purgeBtn);
    [['缓存规则', 'caching/cache-rules'],
     ['SSL / TLS', 'ssl-tls'],
     ['安全 / WAF', 'security'],
     ['域名概述', '']].forEach(function (it) {
      navBtn(zoneGrid, it[0], function () {
        var d = selectedDomain();
        if (!account) return '';
        return d ? base + account + '/' + d + (it[1] ? '/' + it[1] : '') : '';
      }, account ? '先填上面的域名' : '未识别账号 ID：先打开任意账号页面再试');
    });

    var customGrid = group('自定义');
    function renderCustom() {
      while (customGrid.children.length) customGrid.removeChild(customGrid.children[0]);
      var list = customLinks();
      if (!list.length) {
        var empty = document.createElement('div');
        empty.className = 'wb-cf-sheet-status';
        empty.style.margin = '0';
        empty.textContent = '还没有自定义快捷方式，在下面添加';
        customGrid.appendChild(empty);
        return;
      }
      list.forEach(function (it, idx) {
        var b = navBtn(customGrid, it.name, it.url);
        var del = document.createElement('span');
        del.className = 'wb-cf-nav-del';
        del.textContent = '×';
        del.title = '删除';
        del.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation();
          var l = customLinks();
          l.splice(idx, 1);
          lsSet(NAV_CUSTOM_KEY, JSON.stringify(l));
          renderCustom();
        });
        b.appendChild(del);
      });
    }
    renderCustom();
    var row = document.createElement('div');
    row.className = 'wb-cf-nav-row';
    var nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'wb-cf-nav-input';
    nameInput.placeholder = '名称';
    nameInput.setAttribute('aria-label', '自定义快捷方式名称');
    var urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.className = 'wb-cf-nav-input';
    urlInput.placeholder = 'URL，如 example.com/path';
    urlInput.setAttribute('aria-label', '自定义快捷方式 URL');
    var addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'wb-cf-text-btn';
    addBtn.textContent = '添加';
    addBtn.addEventListener('click', function () {
      var url = urlInput.value.trim();
      if (!url) { hint('先填 URL'); return; }
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      var name = nameInput.value.trim() || url.replace(/^https?:\/\//i, '').split('/')[0];
      var list = customLinks();
      list.push({ name: name, url: url });
      lsSet(NAV_CUSTOM_KEY, JSON.stringify(list));
      nameInput.value = '';
      urlInput.value = '';
      status.textContent = '';
      status.className = 'wb-cf-sheet-status';
      renderCustom();
    });
    row.appendChild(nameInput);
    row.appendChild(urlInput);
    row.appendChild(addBtn);
    body.appendChild(row);
    body.appendChild(status);

    var foot = document.createElement('div');
    foot.className = 'wb-cf-sheet-foot';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-cf-text-btn';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', function () { closeNavPanel(true); });
    foot.appendChild(closeBtn);
    sheet.appendChild(foot);

    mask.appendChild(sheet);
    document.body.appendChild(mask);
    syncTopbar();
  }

  /* ---------- 注入工具栏 ---------- */
  var keyBound = false;
  function bindKeys() {
    if (keyBound) return;
    keyBound = true;
    // Esc 只关闭诊断面板，不影响工具菜单
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var ov = document.getElementById(IDs.overlay);
      if (ov && ov.classList.contains('wb-cf-show')) closeOverlay(true);
      else if (document.getElementById(IDs.pastePanel)) closePasteSheet();
      else if (document.getElementById(IDs.navPanel)) closeNavPanel(true);
      else if (document.getElementById(IDs.panel)) closeDiagPanel();
    });
  }

  // 前进/后退/主页已移到全局顶栏，悬浮小条去掉（清理旧元素）
  function ensureNavBar() {
    var bar = document.getElementById(IDs.navBar);
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
  }

  function inOverlayFrame() {
    try {
      var fe = window.frameElement;
      return !!(fe && fe.parentElement && fe.parentElement.id === IDs.overlay);
    } catch (e) { return false; }
  }
  function inject() {
    // 只在自家浮层 iframe 里抑制悬浮 UI；不能用 top!==self 判断，
    // 有些手机浏览器主页面也会报 top!==self，会把图标全误杀。
    if (inOverlayFrame()) return;
    var wrap = document.getElementById(IDs.wrap);
    var navFab = document.getElementById(IDs.navFab);
    adapter = findAdapterForTop() || adapter;
    if (!document.body) return;
    ensureNavBar();

    if (adapter && isEditorPage()) {
      if (navFab && navFab.parentNode) navFab.parentNode.removeChild(navFab);
      if (wrap) return;
      ensureStyle();

      wrap = document.createElement('div');
      wrap.id = IDs.wrap;
      wrap.className = rootClass();

      // 视觉从上到下：快捷 → 诊断 → 复制 → 粘贴 → 清空 → 全选 → 主按钮（全选离主按钮最近）
      wrap.appendChild(mkTool(IDs.nav, '快捷导航', '#0369a1', ICONS.nav, 5, showNavPanel, '快捷'));
      wrap.appendChild(mkTool(IDs.diag, '诊断', '#d97706', ICONS.diag, 4, showDiagPanel, '诊断'));
    wrap.appendChild(mkTool(IDs.copy, '复制全部代码', '#0f766e', ICONS.copy, 3, doCopy, '复制'));
    wrap.appendChild(mkTool(IDs.paste, '粘贴代码', '#7c3aed', ICONS.paste, 2, doPaste, '粘贴'));
    wrap.appendChild(mkTool(IDs.clear, '清空代码', '#dc2626', ICONS.clear, 1, doClear, '清空'));
    wrap.appendChild(mkTool(IDs.select, '全选代码', '#2563eb', ICONS.select, 0, doSelect, '全选'));
    wrap.appendChild(mkFab());

      document.body.appendChild(wrap);
      bindKeys();
      sendToEditor('ping', function () {});
      return;
    }

    // 非编辑页：移除编辑工具栏，只留快捷导航小按钮（登录页不显示）
    if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
    if (location.hostname !== 'dash.cloudflare.com') return;
    if (/^\/(login|sign-up|forgot-password)/.test(location.pathname)) return;
    if (navFab) return;
    ensureStyle();
    navFab = document.createElement('button');
    navFab.id = IDs.navFab;
    navFab.type = 'button';
    navFab.className = rootClass('wb-cf-fab');
    navFab.title = '快捷导航';
    navFab.setAttribute('aria-label', '快捷导航');
    navFab.innerHTML = ICONS.nav;
    navFab.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      showNavPanel();
    });
    document.body.appendChild(navFab);
    bindKeys();
  }

  // 持续轮询（很轻量）：用户从控制台首页点进编辑页时也能及时出现
  setInterval(function () { if (!document.hidden) { try { inject(); } catch (e) {} } }, 800);
})();
