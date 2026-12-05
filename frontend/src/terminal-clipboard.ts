import type { Terminal } from '@xterm/xterm';

interface ClipboardOptions {
  localize: (zh: string, en: string) => string;
  notify: (message: string, error: boolean) => void;
  canPaste?: () => boolean;
  send?: (data: string) => void;
}

interface CutTarget {
  cursorRow: number;
  cursorX: number;
  charCount: number;
}

// 仅当选区位于普通缓冲区的当前光标行、紧邻光标左侧（允许拖选延伸到光标后的行尾空白）且不含换行时，
// 才通过退格键从远端命令行删除原文，避免误删历史输出或全屏程序内容。
function captureCutTarget(terminal: Terminal, text: string): CutTarget | null {
  if (!text || /[\r\n]/.test(text)) return null;
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal') return null;
  const range = terminal.getSelectionPosition();
  if (!range) return null;
  const cursorRow = buffer.baseY + buffer.cursorY;
  if (range.start.y !== cursorRow || range.end.y !== cursorRow) return null;
  if (range.start.x >= buffer.cursorX || range.end.x < buffer.cursorX) return null;
  const line = buffer.getLine(cursorRow);
  if (!line) return null;
  // 光标右侧若仍有非空字符被选中，说明光标不在选区末尾，不能直接发退格。
  if (line.translateToString(true, buffer.cursorX, range.end.x).length > 0) return null;
  const beforeCursor = line.translateToString(false, range.start.x, buffer.cursorX);
  if (beforeCursor.trimEnd() !== text) return null;
  const charCount = Array.from(beforeCursor).length;
  return charCount > 0 ? { cursorRow, cursorX: buffer.cursorX, charCount } : null;
}

// xterm 原生右键菜单依赖隐藏且移动的 textarea，容易被焦点变化或实时输出冲掉选区；
// 使用独立右键菜单可在弹出瞬间快照选区与光标状态，统一承接复制、剪切、粘贴与选择操作。
export function installTerminalClipboard(terminal: Terminal, options: ClipboardOptions): void {
  const element = terminal.element;
  if (!element) throw new Error('Open the terminal before installing clipboard support');
  const canPaste = options.canPaste ?? (() => true);

  const menu = document.createElement('div');
  menu.className = 'terminal-context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const createMenuItem = () => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    return button;
  };

  const copy = createMenuItem();
  const cut = createMenuItem();
  const paste = createMenuItem();
  const separator = document.createElement('div');
  separator.className = 'terminal-context-separator';
  separator.setAttribute('role', 'separator');
  const selectAll = createMenuItem();
  const clearSelection = createMenuItem();
  const menuItems = [copy, cut, paste, selectAll, clearSelection];
  menu.append(copy, cut, paste, separator, selectAll, clearSelection);
  document.body.append(menu);

  let selectedText = '';
  let cutTarget: CutTarget | null = null;
  let nativePasteHandled = false;
  let pasteFallbackTimer = 0;

  const enabledMenuItems = () => menuItems.filter((item) => !item.disabled);

  const close = (focus = false) => {
    menu.hidden = true;
    selectedText = '';
    cutTarget = null;
    if (focus) terminal.focus();
  };

  // 旧浏览器或剪贴板写入权限受限时，仍可通过临时只读 textarea 执行用户触发的 execCommand('copy')；
  // 写入仅限于本地剪贴板，绝不把选中内容发往 SSH 通道。
  const legacyCopy = (text: string): boolean => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:0';
    const parent = document.fullscreenElement?.contains(element) ? document.fullscreenElement : document.body;
    parent.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand('copy');
    } finally {
      textarea.remove();
      terminal.focus();
    }
  };

  const writeClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch {
          return legacyCopy(text);
        }
      }
      return legacyCopy(text);
    } catch {
      return false;
    }
  };

  const copyText = async (text: string) => {
    if (!text) return;
    if (await writeClipboard(text)) {
      options.notify(options.localize('已复制选中文字。', 'Selected text copied.'), false);
    } else {
      options.notify(options.localize('复制失败，请检查浏览器剪贴板权限。', 'Copy failed. Check browser clipboard permissions.'), true);
    }
  };

  const finishCut = (target: CutTarget | null) => {
    terminal.clearSelection();
    const buffer = terminal.buffer.active;
    // 再次核对光标未因实时 SSH 输出移动，确保退格只删除刚才选中的输入内容。
    const canDelete = target !== null
      && canPaste()
      && Boolean(options.send)
      && buffer.type === 'normal'
      && buffer.baseY + buffer.cursorY === target.cursorRow
      && buffer.cursorX === target.cursorX;
    if (canDelete) {
      options.send!('\x7f'.repeat(target.charCount));
      options.notify(options.localize('已剪切选中文字。', 'Selected text cut.'), false);
      return;
    }
    options.notify(
      options.localize('已复制选中文字（历史输出区无法直接删除）。', 'Selected text copied (terminal output cannot be deleted).'),
      false,
    );
  };

  const cutText = async (text: string, target: CutTarget | null) => {
    if (!text) return;
    if (await writeClipboard(text)) {
      finishCut(target);
    } else {
      options.notify(options.localize('剪切失败，请检查浏览器剪贴板权限。', 'Cut failed. Check browser clipboard permissions.'), true);
    }
  };

  const pasteFromClipboard = async () => {
    if (!canPaste()) return;
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard read unavailable');
      const text = await navigator.clipboard.readText();
      if (!canPaste()) return;
      if (!text) {
        options.notify(options.localize('剪贴板为空。', 'Clipboard is empty.'), false);
        return;
      }
      terminal.clearSelection();
      terminal.paste(text);
    } catch {
      options.notify(
        options.localize('粘贴失败，请检查浏览器剪贴板权限，或使用快捷键粘贴。', 'Paste failed. Check browser clipboard permissions or use a keyboard shortcut.'),
        true,
      );
    }
  };

  // 尊重启用鼠标上报的远端程序（如 tmux / vim）：普通右键透传给 PTY，Shift+右键始终打开本地菜单。
  const useLocalMenu = (event: MouseEvent) =>
    terminal.modes.mouseTrackingMode === 'none' || event.shiftKey;
  element.addEventListener('mousedown', (event) => {
    if (event.button !== 2 || !useLocalMenu(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  element.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!useLocalMenu(event)) {
      close();
      return;
    }
    selectedText = terminal.getSelection();
    cutTarget = captureCutTarget(terminal, selectedText);
    // 全屏元素位于浏览器 top layer，挂载到 body 的菜单会被全屏终端遮挡。
    const parent = document.fullscreenElement?.contains(element) ? document.fullscreenElement : document.body;
    parent.appendChild(menu);
    const hasSelection = selectedText.length > 0;
    copy.textContent = options.localize('复制', 'Copy');
    copy.disabled = !hasSelection;
    cut.textContent = options.localize('剪切', 'Cut');
    cut.disabled = !hasSelection;
    paste.textContent = options.localize('粘贴', 'Paste');
    paste.disabled = !canPaste();
    selectAll.textContent = options.localize('全选', 'Select all');
    clearSelection.textContent = options.localize('取消选择', 'Clear selection');
    clearSelection.disabled = !hasSelection;
    menu.hidden = false;
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - bounds.width))}px`;
    menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - bounds.height))}px`;
    enabledMenuItems()[0]?.focus({ preventScroll: true });
  }, true);

  // 捕获原生 paste 事件：已连接时清理旧选区并交给 xterm 处理（保留括号粘贴模式），未连接时拦截。
  element.addEventListener('paste', (event) => {
    nativePasteHandled = true;
    if (!canPaste()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    terminal.clearSelection();
  }, true);

  // 支持浏览器菜单栏或系统触发的原生 cut 事件。
  element.addEventListener('cut', (event) => {
    if (!terminal.hasSelection()) return;
    const text = terminal.getSelection();
    const target = captureCutTarget(terminal, text);
    event.preventDefault();
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', text);
      finishCut(target);
    } else {
      void cutText(text, target);
    }
  });

  copy.addEventListener('click', () => {
    const text = selectedText;
    close(true);
    void copyText(text);
  });
  cut.addEventListener('click', () => {
    const text = selectedText;
    const target = cutTarget;
    close(true);
    void cutText(text, target);
  });
  paste.addEventListener('click', () => {
    close(true);
    void pasteFromClipboard();
  });
  selectAll.addEventListener('click', () => {
    close(true);
    terminal.selectAll();
  });
  clearSelection.addEventListener('click', () => {
    close(true);
    terminal.clearSelection();
  });

  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const items = enabledMenuItems();
      if (items.length === 0) return;
      if (event.key === 'Home') {
        items[0].focus();
        return;
      }
      if (event.key === 'End') {
        items[items.length - 1].focus();
        return;
      }
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = index < 0 ? 0 : (index + step + items.length) % items.length;
      items[next].focus();
    } else if (event.key === 'Tab') close();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.hidden && !menu.contains(event.target as Node)) close();
  }, true);
  window.addEventListener('blur', () => close());
  window.addEventListener('resize', () => close());
  document.addEventListener('scroll', () => close(), true);

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.altKey) return true;
    const key = event.key.toLowerCase();
    const primary = event.ctrlKey || event.metaKey;
    const ctrlShift = event.ctrlKey && event.shiftKey && !event.metaKey;

    const copyKey = (primary && key === 'c')
      || (event.ctrlKey && !event.shiftKey && !event.metaKey && event.key === 'Insert');
    if (copyKey) {
      if (!terminal.hasSelection()) {
        // Ctrl+Shift+C 无选区时拦截，避免打开浏览器检查器；普通 Ctrl+C 保留中断信号。
        if (ctrlShift) {
          event.preventDefault();
          return false;
        }
        return true;
      }
      event.preventDefault();
      if (event.type === 'keydown') void copyText(terminal.getSelection());
      return false;
    }

    const cutKey = (primary && key === 'x')
      || (!event.ctrlKey && !event.metaKey && event.shiftKey && event.key === 'Delete');
    if (cutKey) {
      if (!terminal.hasSelection()) {
        // 无选区时保留 Ctrl+X 给 nano/emacs/bash，仅拦截 Ctrl+Shift+X。
        if (ctrlShift) {
          event.preventDefault();
          return false;
        }
        return true;
      }
      event.preventDefault();
      if (event.type === 'keydown') {
        const text = terminal.getSelection();
        void cutText(text, captureCutTarget(terminal, text));
      }
      return false;
    }

    const pasteKey = (primary && key === 'v')
      || (!event.ctrlKey && !event.metaKey && event.shiftKey && event.key === 'Insert');
    if (pasteKey) {
      // 不调用 preventDefault，让浏览器优先触发原生 paste 事件（免读剪贴板授权弹窗）；
      // 若浏览器未对该组合键触发原生 paste（如部分环境下的 Ctrl+Shift+V），再回退到 Clipboard API。
      if (event.type === 'keydown' && canPaste()) {
        nativePasteHandled = false;
        window.clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = window.setTimeout(() => {
          pasteFallbackTimer = 0;
          if (!nativePasteHandled && canPaste()) void pasteFromClipboard();
        }, 0);
      }
      return false;
    }

    const selectAllKey = (ctrlShift && key === 'a')
      || (event.metaKey && !event.ctrlKey && !event.shiftKey && key === 'a');
    if (selectAllKey) {
      event.preventDefault();
      if (event.type === 'keydown') terminal.selectAll();
      return false;
    }

    return true;
  });
}
