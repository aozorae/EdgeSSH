import { api, saveHost, removeHost, refreshHostLocation, hostCredentials, type CloudHost, type HostInput } from './cloud-api';
import type { HostGlobe } from './globe';
import type { FilePage } from './file-page';
import type { Snippets } from './snippets';
import { ForwardPage } from './forward-page';
import { createElement, KeyRound, Bot, Clock3 } from 'lucide';
import { TasksPage } from './tasks-page';
import { Keychain, fillKeychainSelect } from './keychain';
import { AgentCliPage } from './agent-cli-page';
import { countryFlag } from './flags';
import { systemIcon } from './os-icons';
import { testConnection } from './connection-test';
import { fillJumpHosts, jumpName } from './jump-host';
import './dashboard.css';

interface DashboardActions {
  files: FilePage;
  snippets: Snippets;
  keychain: Keychain;
  refresh(): Promise<CloudHost[]>;
  connect(host: CloudHost): Promise<void>;
  quickConnect(): void;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

const paletteKey = 'workers-webssh.dashboardPalette';
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
const palettes = [
  { id: 'mint', label: '薄荷黑' },
  { id: 'orange', label: '炭黑橙' },
  { id: 'blue', label: '深海蓝' },
  { id: 'white', label: '浅白橙' },
] as const;
type PaletteId = (typeof palettes)[number]['id'];

const icons = {
  home: '<path d="m3 10 9-7 9 7v10H3Z"/><path d="M9 20v-7h6v7"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M8 6.5h.01M8 17.5h.01M15 6.5h2M15 17.5h2"/>',
  terminal: '<path d="m5 6 6 6-6 6m8 0h6"/>',
  forward: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M7 14h10m-3-3 3 3-3 3"/>',
  snippets: '<path d="M9 3H7a2 2 0 0 0-2 2v4l-2 3 2 3v4a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v4l2 3-2 3v4a2 2 0 0 1-2 2h-2"/>',
  folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 9h18"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 12 3 3 5-6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
};
function icon(name: keyof typeof icons): string { return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`; }

export class Dashboard {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private group = '';
  private globe?: HostGlobe;
  private editing?: CloudHost;
  private busy = false;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  private returnFocus?: HTMLElement;
  private closePaletteMenu?: () => void;
  private readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;
  private readonly forwarding = new ForwardPage();
  private readonly agentCli = new AgentCliPage();
  private readonly tasks = new TasksPage();

  constructor(private readonly actions: DashboardActions) {
    this.root.id = 'dashboard';
    this.root.innerHTML = `
      <header class="home-header">
        <a class="home-brand" href="/" aria-label="EdgeSSH 首页"><span class="brand-chevron">›_</span>Edge<span>SSH</span></a>
        <label class="home-search">${icon('search')}<input id="host-search" type="search" placeholder="搜索主机、分组或 IP 地址" aria-label="搜索主机"><kbd>Ctrl K</kbd></label>
        <button class="home-button primary header-add" data-add>＋ 新建主机</button>
        <div class="home-account">
          <div class="palette-picker">
            <button id="dashboard-theme" type="button" aria-label="切换首页配色" aria-haspopup="menu" aria-expanded="false" aria-controls="dashboard-theme-menu">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
            </button>
            <div id="dashboard-theme-menu" class="palette-menu" role="menu" aria-label="选择首页配色" hidden>
              ${palettes.map(({ id, label }) => `<button type="button" class="palette-option" role="menuitemradio" aria-checked="false" data-palette="${id}"><span class="palette-swatch" aria-hidden="true"></span><span class="palette-name">${label}</span><svg class="palette-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.5 17 19 7.5" /></svg></button>`).join('')}
            </div>
          </div>
          <span class="account-avatar">A</span><span id="account-label">验证身份中</span><a id="account-action" href="/auth/login" title="管理员登录">登录</a></div>
      </header>
      <div class="home-layout">
        <nav class="home-rail" aria-label="主导航">
          <button class="rail-item selected" id="rail-overview" aria-current="page">${icon('home')}<span>总览</span></button>
          <button class="rail-item" id="rail-files">${icon('folder')}<span>文件管理</span></button>
          <button class="rail-item" id="rail-snippets">${icon('snippets')}<span>代码片段</span></button>
          <button class="rail-item" id="rail-tasks"><span data-i18n-zh="定时任务" data-i18n-en="Schedules">定时任务</span></button>
          <button class="rail-item" id="rail-keychain"><span>密钥链</span></button>
          <button class="rail-item" id="rail-forward">${icon('forward')}<span>端口转发</span></button>
          <button class="rail-item" id="rail-agent-cli"><span>Agent CLI</span></button>
          <button class="rail-item" id="quick-connect">${icon('terminal')}<span>快速连接</span></button>
          <span class="rail-security" title="管理员身份认证">${icon('shield')}<span id="auth-provider-label">身份<br>保护</span></span>
        </nav>
        <main class="home-content">
          <div id="home-notice" class="home-notice" role="status" hidden></div>
          <div class="home-main-grid">
            <section class="hosts-pane" aria-labelledby="hosts-heading">
              <div class="home-section-heading"><div><p class="home-eyebrow">YOUR INFRASTRUCTURE</p><h1 id="hosts-heading">我的主机</h1><p>安全保存，随处连接。</p></div><button class="home-button" data-add>＋ 添加主机</button></div>
              <div class="host-filters" id="host-filters" aria-label="按分组筛选"></div>
              <div id="host-list" class="host-list" aria-live="polite"><p class="home-empty">正在从云端加载主机…</p></div>
              <div class="host-list-footer"><span id="host-total">0 台主机</span><button class="home-text-button" id="refresh-hosts">刷新列表 ↻</button></div>
            </section>
            <section class="globe-pane" aria-labelledby="globe-heading">
              <div class="globe-heading"><p class="home-eyebrow">A SMALLER WORLD</p><h2 id="globe-heading">散布全球，<br><span>就在手边。</span></h2><p>点击国旗，即刻连接。</p></div>
              <div class="host-globe" id="host-globe" aria-label="主机地理分布，可拖动旋转；也可使用主机列表连接"></div>
              <div class="globe-meta"><span id="region-count">0 个地区</span><button id="pause-globe" class="home-text-button" aria-pressed="false">暂停旋转</button></div>
              <p class="globe-caption">城市级近似定位 · 位置不代表在线状态</p>
            </section>
          </div>
          <section class="home-bottom" aria-label="存储与连接信息">
            <div class="storage-note">${icon('shield')}<div><strong>凭据留在你的加密保险箱</strong><p>管理员认证 · D1 加密存储 · 密钥仅在 Worker</p></div><span class="storage-tag">AES-256-GCM</span></div>
            <button class="quick-card" id="bottom-quick">${icon('terminal')}<span><strong>临时连接</strong><small>打开完整 SSH 工作台</small></span><span>↗</span></button>
          </section>
          <footer class="home-footer"><span>EdgeSSH / Private workspace</span><span>首次保存时查询公网 IP 位置，失败时仍可连接。</span><a href="https://mappojs.com/" target="_blank" rel="noopener noreferrer">地图数据与灵感来自 Mappo.js</a></footer>
        </main>
      </div>
      <dialog id="host-editor-dialog" class="host-dialog" aria-labelledby="host-dialog-title">
        <form id="cloud-host-form" autocomplete="off">
          <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED HOST</p><h2 id="host-dialog-title">添加主机</h2></div><button type="button" class="home-button close-dialog" aria-label="关闭">×</button></div>
          <p class="dialog-intro">保存到你的云端主机库，不会写入浏览器本地存储。</p>
          <div class="host-form-grid">
            <label>名称<input name="name" maxlength="80" placeholder="例如：Tokyo VPS" required></label>
            <label>分组<input name="group" maxlength="40" value="个人" list="host-groups"><datalist id="host-groups"></datalist></label>
            <label class="wide">主机地址<input name="host" maxlength="253" placeholder="IP 地址或域名" required spellcheck="false"></label>
            <label>SSH 用户名<input name="username" value="root" maxlength="128" required spellcheck="false"></label>
            <label>端口<input name="port" type="number" min="1" max="65535" value="22" required></label>
            <label class="wide">跳板机（ProxyJump）<select name="jumpHostId"></select></label>
            <label class="wide">认证方式<select name="authMethod"><option value="password">密码</option><option value="publickey">上传 / 填写私钥</option><option value="keychain">密钥链</option></select></label>
            <label class="wide" id="cloud-password-field">密码<input name="password" type="password" maxlength="4096" autocomplete="new-password"><small class="credential-help">密码会由 Worker 加密后保存。</small></label>
            <label class="wide" id="cloud-key-field" hidden>私钥<textarea name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea><small class="credential-help">OpenSSH 新格式私钥；若设了口令，请在下方填写。</small></label>
            <label class="wide" id="cloud-key-file-field" hidden>私钥文件<input name="privateKeyFile" type="file" accept=".pem,.key,.openssh,text/plain"></label>
            <label class="wide" id="cloud-keychain-field" hidden>已有密钥<select name="keychainId"><option value="">选择密钥</option></select></label>
            <label class="wide" id="cloud-key-passphrase-field" hidden>私钥口令<input name="keyPassphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help">私钥带口令时填写，与凭据一起加密保存；未加密则留空。</small></label>
          </div>
          <details class="host-advanced"><summary>高级设置</summary><div class="host-form-grid">
            <label class="wide">主机指纹<input name="fingerprint" placeholder="SHA256:…，首次连接时确认" maxlength="128"></label>
            <label class="wide">初始命令<input name="initialCommand" maxlength="4096" placeholder="可选"></label>
            <label>终端类型<input name="termType" value="xterm-256color" maxlength="64" required></label>
            <label>编码<select name="encoding"><option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option><option value="big5">Big5</option></select></label>
          </div></details>
          <p class="host-form-disclosure">首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。</p>
          <p id="host-form-error" class="host-form-error" role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button close-dialog" type="button">取消</button><button class="home-button" id="test-cloud-host" type="button">测试连接</button><button class="home-button primary" id="save-cloud-host" type="submit">加密保存</button></div>
        </form>
      </dialog>`;
    this.setupPalette();
    document.body.prepend(this.root);
    this.get('.home-layout').append(this.actions.files.root);
    this.get('.home-layout').append(this.actions.snippets.page);
    this.get('.home-layout').append(this.forwarding.root);
    this.get('.home-layout').append(this.actions.keychain.root);
    this.get('.home-layout').append(this.agentCli.root);
    this.get('.home-layout').append(this.tasks.root);
    this.get('#rail-tasks').prepend(createElement(Clock3));
    if (document.documentElement.lang === 'en') this.get('#rail-tasks span').textContent = 'Schedules';
    this.get('#rail-keychain').prepend(createElement(KeyRound));
    this.get('#rail-agent-cli').prepend(createElement(Bot));
    this.actions.keychain.addEventListener('change', () => fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys));
    this.dialog = this.get<HTMLDialogElement>('#host-editor-dialog');
    this.form = this.get<HTMLFormElement>('#cloud-host-form');
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : '退出失败，请重试。'); }
    });
    window.addEventListener('auth-required', () => this.signedOut());
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.openEditor()));
    this.root.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => this.closeEditor()));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => { this.form.reset(); this.editing = undefined; this.returnFocus?.focus(); });
    this.get('#host-search').addEventListener('input', () => this.renderList());
    this.get('#refresh-hosts').addEventListener('click', () => void this.refresh());
    this.get('#rail-overview').addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!this.isHome && !(await this.actions.leaveWorkspace())) return;
      this.show();
    });
    this.get('#rail-files').addEventListener('click', () => this.showFiles());
    this.get('#rail-snippets').addEventListener('click', () => this.showSnippets());
    this.get('#rail-tasks').addEventListener('click', () => this.showTasks());
    this.get('#rail-keychain').addEventListener('click', () => this.showKeychain());
    this.get('#rail-forward').addEventListener('click', () => this.showForwarding());
    this.get('#rail-agent-cli').addEventListener('click', () => this.showAgentCli());
    for (const id of ['#quick-connect', '#bottom-quick']) this.get(id).addEventListener('click', async () => {
      if (this.busy || !this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.openWorkspace(); this.actions.quickConnect();
    });
    this.field('authMethod').addEventListener('change', () => this.updateCredentialFields());
    this.field('jumpHostId').addEventListener('change', () => {
      this.field('fingerprint').value = '';
      this.updateRouteNotice();
    });
    this.field('privateKeyFile').addEventListener('change', async () => {
      const input = this.field('privateKeyFile') as HTMLInputElement;
      const file = input.files?.[0]; input.setCustomValidity(''); if (!file) return;
      input.setCustomValidity('正在读取私钥文件。');
      try {
        if (file.size > 65536) throw new Error('私钥文件不能超过 64 KiB。');
        const text = await file.text();
        if (this.dialog.open && input.files?.[0] === file) { this.field('privateKey').value = text; input.setCustomValidity(''); }
      } catch (error) {
        if (input.files?.[0] !== file) return;
        input.setCustomValidity('私钥文件读取失败，请重新选择。');
        this.get('#host-form-error').textContent = error instanceof Error ? error.message : '私钥读取失败。'; this.get('#host-form-error').hidden = false;
      }
    });
    this.get('#test-cloud-host').addEventListener('click', () => void this.test());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
    const rotationButton = this.get('#pause-globe');
    rotationButton.addEventListener('click', () => {
      // 初始和继续都遵循系统偏好，只有明确选择强制旋转后才忽略减少动画设置。
      this.rotation = this.rotation === 'paused' ? 'resumed'
        : this.rotation === 'resumed' ? 'forced' : 'paused';
      rotationButton.setAttribute('aria-pressed', String(this.paused));
      rotationButton.textContent = this.paused ? '继续旋转'
        : this.rotation === 'resumed' ? '强制旋转' : '暂停旋转';
      this.updateGlobeRotation();
    });
    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && this.isHome && !this.dialog.open) {
        event.preventDefault(); this.get<HTMLInputElement>('#host-search').focus();
      }
    });
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.textContent = '← 主机总览'; back.type = 'button';
    back.addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.show(); void this.refresh();
    });
    document.querySelector('#app .topbar-actions')!.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.textContent = '文件管理'; files.type = 'button';
    files.addEventListener('click', () => this.showFiles());
    document.querySelector('#app .topbar-actions')!.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.textContent = '端口转发'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => this.showForwarding());
    document.querySelector('#app .topbar-actions')!.append(forwarding);
    this.show();
  }

  private updateGlobeRotation(): void {
    this.globe?.setActive(this.isHome && !this.paused, this.rotation === 'forced');
  }

  private setupPalette(): void {
    // 首次进入时匹配终端明暗，用户主动选择过首页配色后则各自独立。
    let current: PaletteId = document.documentElement.dataset.theme === 'light' ? 'white' : 'mint';
    try {
      const saved = localStorage.getItem(paletteKey);
      const matched = palettes.find(item => item.id === saved);
      if (matched) current = matched.id;
    } catch { /* 禁用存储时沿用终端明暗。 */ }

    const picker = this.get('.palette-picker');
    const trigger = this.get<HTMLButtonElement>('#dashboard-theme');
    const menu = this.get('#dashboard-theme-menu');
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('.palette-option'));

    const apply = (next: PaletteId) => {
      current = next;
      document.body.dataset.dashboardPalette = current;
      for (const option of options) {
        option.setAttribute('aria-checked', String(option.dataset.palette === current));
      }
      this.globe?.refreshColors();
    };
    const close = (restoreFocus = false) => {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    };
    const open = (focusTarget?: HTMLButtonElement) => {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      if (focusTarget) focusTarget.focus();
    };
    const activeOption = () => options.find(option => option.dataset.palette === current) ?? options[0];

    this.closePaletteMenu = () => close();
    apply(current);

    trigger.addEventListener('click', (event) => {
      if (!menu.hidden) { close(); return; }
      // 键盘触发（detail === 0）时自动聚焦当前配色项，便于继续用方向键切换。
      open(event.detail === 0 ? activeOption() : undefined);
    });
    menu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLButtonElement>('.palette-option');
      const next = option?.dataset.palette as PaletteId | undefined;
      if (!next) return;
      apply(next);
      try { localStorage.setItem(paletteKey, next); } catch { /* 无法持久化时仍保留本页配色。 */ }
      close(true);
    });
    // 统一在容器层处理菜单键盘事件，避免触发按钮与容器重复消费同一次按键。
    picker.addEventListener('keydown', (event) => {
      if (menu.hidden) {
        if (event.target === trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          open(event.key === 'ArrowUp' ? options[options.length - 1] : activeOption());
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'Tab') { close(); return; }
      const focusedIndex = options.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const base = focusedIndex >= 0 ? focusedIndex : options.indexOf(activeOption());
        options[(base + delta + options.length) % options.length].focus();
      } else if (focusedIndex >= 0 && event.key === 'Home') {
        event.preventDefault();
        options[0].focus();
      } else if (focusedIndex >= 0 && event.key === 'End') {
        event.preventDefault();
        options[options.length - 1].focus();
      }
    });
    // 点击选择器外部时收起菜单，避免遮挡页面内容。
    document.addEventListener('pointerdown', (event) => {
      if (!menu.hidden && !picker.contains(event.target as Node)) close();
    });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private field(name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  }

  async start(): Promise<void> {
    try {
      const { account, provider } = await api<{ account: { username: string }; provider: string }>('/api/auth/me');
      this.authenticated = true;
      this.get('#account-label').textContent = account.username;
      this.get('.account-avatar').textContent = account.username.slice(0, 1).toUpperCase();
      this.get('#auth-provider-label').textContent = provider === 'github' ? 'GitHub' : 'Access';
      this.agentCli.setProvider(provider);
      const action = this.get<HTMLAnchorElement>('#account-action');
      action.textContent = '退出'; action.title = '退出登录'; action.href = '/api/auth/logout';
      await this.refresh();
    } catch (error) {
      this.signedOut();
      this.notice(error instanceof Error ? error.message : '无法验证管理员身份。');
    }
    try {
      const { HostGlobe } = await import('./globe');
      this.globe = new HostGlobe(this.get('#host-globe'), (host) => void this.connectHost(host));
      this.globe.setHosts(this.hosts);
      this.updateGlobeRotation();
    } catch { this.get('#host-globe').textContent = '地图暂不可用，请从主机列表连接。'; }
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.actions.files.setHosts(hosts);
    this.forwarding.setHosts(hosts);
    if (this.group && !hosts.some((host) => host.group === this.group)) this.group = '';
    this.renderFilters(); this.renderList();
    this.globe?.setHosts(hosts);
    this.get('#region-count').textContent = `${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} 个国家 / 地区`;
    this.get('#host-total').textContent = `${hosts.length} 台主机 · ${hosts.filter((host) => !host.location).length} 台位置未知`;
  }

  async refresh(): Promise<void> {
    const button = this.get<HTMLButtonElement>('#refresh-hosts');
    button.disabled = true;
    try { this.setHosts(await this.actions.refresh()); this.get('#home-notice').hidden = true; }
    catch (error) { this.notice(error instanceof Error ? error.message : '主机加载失败，请重试。'); }
    finally { button.disabled = false; }
  }

  show(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = true; this.root.hidden = false;
    this.get('.home-content').hidden = false;
    this.selectNavigation('rail-overview');
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'dashboard';
    this.globe?.refreshColors();
    this.updateGlobeRotation();
  }

  openWorkspace(): void {
    this.tasks.hide();
    this.closePaletteMenu?.();
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    document.body.dataset.view = 'workspace';
    this.globe?.setActive(false);
    window.dispatchEvent(new Event('resize'));
    this.actions.snippets.load();
  }

  showFiles(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'files';
    this.selectNavigation('rail-files');
    this.globe?.setActive(false);
    this.actions.files.show();
  }

  showSnippets(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.actions.files.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'snippets';
    this.selectNavigation('rail-snippets');
    this.globe?.setActive(false);
    this.actions.snippets.show();
  }

  showForwarding(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'forward';
    this.selectNavigation('rail-forward');
    this.globe?.setActive(false);
    this.forwarding.show();
  }

  showKeychain(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'keychain'; this.selectNavigation('rail-keychain');
    this.get('#rail-keychain').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.actions.keychain.show();
  }

  showAgentCli(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide(); this.actions.keychain.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'agent-cli'; this.selectNavigation('rail-agent-cli');
    this.get('#rail-agent-cli').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.agentCli.show();
  }

  showTasks(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide();
    this.actions.keychain.hide(); this.agentCli.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'tasks'; this.selectNavigation('rail-tasks');
    this.get('#rail-tasks').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.tasks.show(this.hosts);
  }

  private selectNavigation(id: string): void {
    if (id !== 'rail-tasks') this.tasks.hide();
    this.root.querySelectorAll<HTMLElement>('.rail-item').forEach((button) => {
      button.classList.toggle('selected', button.id === id);
      if (button.id === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  private notice(message: string): void {
    const notice = this.get('#home-notice'); notice.textContent = message; notice.hidden = false;
  }

  private signedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    void this.actions.leaveWorkspace(true);
    this.actions.snippets.clear();
    this.actions.keychain.clear();
    this.authenticated = false;
    this.get('#account-label').textContent = '未登录';
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.href = '/auth/login'; action.textContent = '登录'; action.title = '管理员登录';
    this.setHosts([]);
    this.get('#host-list').textContent = '请点击右上角「登录」验证管理员身份。';
    this.root.querySelectorAll<HTMLButtonElement>('[data-add], #quick-connect, #bottom-quick, #rail-snippets, #rail-keychain, #rail-tasks').forEach((button) => { button.disabled = true; });
    this.show();
  }

  private renderFilters(): void {
    const root = this.get('#host-filters'); root.replaceChildren();
    for (const group of ['', ...new Set(this.hosts.map((host) => host.group))]) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.group === group ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.group === group));
      button.textContent = `${group || '全部主机'}  ${group ? this.hosts.filter((host) => host.group === group).length : this.hosts.length}`;
      button.addEventListener('click', () => { this.group = group; this.renderFilters(); this.renderList(); });
      root.append(button);
    }
  }

  private renderList(): void {
    const query = this.get<HTMLInputElement>('#host-search').value.trim().toLowerCase();
    const hosts = this.hosts.filter((host) => (!this.group || host.group === this.group)
      && [host.name, host.host, host.username, host.group, host.location?.city ?? ''].join(' ').toLowerCase().includes(query));
    const list = this.get('#host-list'); list.replaceChildren();
    if (!hosts.length) {
      const empty = document.createElement('div'); empty.className = 'home-empty';
      empty.innerHTML = `${icon('server')}<strong></strong><p></p>`;
      empty.querySelector('strong')!.textContent = this.hosts.length ? '没有匹配的主机' : '从你的第一台服务器开始';
      empty.querySelector('p')!.textContent = this.hosts.length ? '试试其他名称、分组或 IP 地址。' : '添加主机后，它会出现在列表与地球上。';
      list.append(empty); return;
    }
    for (const group of new Set(hosts.map((host) => host.group))) {
      const heading = document.createElement('h3'); heading.className = 'host-group-heading';
      heading.textContent = `${group} · ${hosts.filter((host) => host.group === group).length}`; list.append(heading);
      for (const host of hosts.filter((host) => host.group === group)) {
        const row = document.createElement('article'); row.className = 'host-row';
        const symbol = document.createElement('span'); symbol.className = 'host-symbol';
        symbol.innerHTML = systemIcon(host.system, icon('server'));
        const systemLabel = host.system
          ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' · ')
          : '连接主机后自动探测操作系统';
        symbol.title = systemLabel;
        symbol.setAttribute('role', 'img');
        symbol.setAttribute('aria-label', systemLabel);
        const copy = document.createElement('div'); copy.className = 'host-copy';
        const name = document.createElement('strong'); name.textContent = host.name;
        const address = document.createElement('span'); address.textContent = `${host.username}@${host.host}:${host.port}`; address.title = address.textContent;
        copy.append(name, address);
        const location = document.createElement('span'); location.className = 'host-location';
        const locationText = document.createElement('span'); locationText.className = 'host-location-text';
        const via = host.jumpHostId ? '经 ' + jumpName(this.hosts, host.jumpHostId) : '';
        if (host.location) {
          const place = host.location.city || host.location.region || host.location.country;
          locationText.textContent = place;
          location.title = [via, place, host.location.region, host.location.country, host.location.ip].filter(Boolean).join(' · ');
          if (via) {
            address.textContent += ' · ' + via;
            address.title = address.textContent;
          }
          location.append(countryFlag(host.location.countryCode), locationText);
        } else if (via) {
          locationText.textContent = via;
          location.title = via + '，连接后按目标机的公网出口定位';
          location.append(locationText);
        } else {
          location.classList.add('unknown');
          locationText.textContent = '位置未知';
          location.append(locationText);
        }
        const relocate = document.createElement('button'); relocate.type = 'button'; relocate.className = 'host-location-refresh';
        relocate.innerHTML = icon('refresh'); relocate.title = '重新获取公网 IP 与位置';
        relocate.setAttribute('aria-label', `重新获取 ${host.name} 的公网 IP 与位置`);
        relocate.addEventListener('click', () => void this.refreshLocation(host, relocate));
        if (!host.jumpHostId) location.append(relocate);
        const connect = document.createElement('button'); connect.className = 'home-button connect-host'; connect.textContent = '连接'; connect.type = 'button';
        connect.addEventListener('click', () => void this.connectHost(host));
        const edit = document.createElement('button'); edit.className = 'host-row-action'; edit.textContent = '编辑'; edit.type = 'button'; edit.setAttribute('aria-label', `编辑 ${host.name}`);
        edit.addEventListener('click', () => this.openEditor(host));
        const remove = document.createElement('button'); remove.className = 'host-row-action delete'; remove.textContent = '×'; remove.type = 'button'; remove.setAttribute('aria-label', `删除 ${host.name}`);
        remove.addEventListener('click', async () => {
          if (!confirm(`删除主机「${host.name}」及保存的凭据？此操作不会删除服务器。`)) return;
          remove.disabled = true;
          try { await removeHost(host.id); await this.refresh(); }
          catch (error) { this.notice(error instanceof Error ? error.message : '删除失败。'); remove.disabled = false; }
        });
        row.append(symbol, copy, location, connect, edit, remove); list.append(row);
      }
    }
  }

  private async refreshLocation(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    this.notice(`正在重新获取 ${host.name} 的公网 IP 与位置…`);
    try {
      const updated = await refreshHostLocation(host.id);
      this.setHosts(this.hosts.map((item) => item.id === updated.id ? updated : item));
      if (updated.location) {
        const place = updated.location.city || updated.location.region || updated.location.country;
        this.notice(`已定位 ${host.name}：${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`);
      } else this.notice(`仍无法获取 ${host.name} 的公网 IP 位置，请检查主机地址或稍后重试。`);
    } catch (error) {
      this.notice(error instanceof Error ? error.message : '重新定位失败，请稍后重试。');
      button.disabled = false;
    }
  }

  private async connectHost(host: CloudHost): Promise<void> {
    if (this.busy) return;
    this.busy = true; this.root.setAttribute('aria-busy', 'true');
    this.notice(`正在读取 ${host.name} 的连接凭据…`);
    try { await this.actions.connect(host); this.openWorkspace(); this.get('#home-notice').hidden = true; }
    catch (error) { this.notice(error instanceof Error ? error.message : '连接准备失败。'); }
    finally { this.busy = false; this.root.removeAttribute('aria-busy'); }
  }

  private openEditor(host?: CloudHost): void {
    if (this.busy) return;
    this.returnFocus = document.activeElement as HTMLElement;
    this.editing = host; this.form.reset();
    (this.field('privateKeyFile') as HTMLInputElement).setCustomValidity('');
    this.get('#host-dialog-title').textContent = host ? '编辑主机' : '添加主机';
    for (const name of ['name', 'group', 'host', 'port', 'username', 'authMethod', 'fingerprint', 'initialCommand', 'termType', 'encoding'] as const) {
      if (host) this.field(name).value = String(host[name]);
    }
    if (host?.keychainId) this.field('authMethod').value = 'keychain';
    fillJumpHosts(this.field('jumpHostId') as HTMLSelectElement, this.hosts, host?.jumpHostId, host?.id);
    this.updateRouteNotice();
    fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys, host?.keychainId ?? '');
    this.root.querySelectorAll('.credential-help').forEach((node) => { node.textContent = host ? '留空保留已保存的凭据；切换认证方式时需填写新凭据。' : '凭据仅由 Worker 加密后存入 D1。'; });
    const groups = this.get('#host-groups'); groups.replaceChildren();
    for (const group of new Set(this.hosts.map((item) => item.group))) {
      const option = document.createElement('option'); option.value = group; groups.append(option);
    }
    this.get('#host-form-error').hidden = true;
    this.updateCredentialFields(); this.dialog.showModal(); this.field('name').focus();
  }

  private closeEditor(): void { if (!this.busy) this.dialog.close(); }
  private updateRouteNotice(): void {
    this.get('.host-form-disclosure').textContent = this.field('jumpHostId').value
      ? '跳板机负责解析内网地址。连接后，目标机将访问公共服务获取出口 IP，用于估算位置。'
      : '直连会查询公网 IP 和位置。要使用跳板，请先直连跳板机并核对、记住指纹。';
  }
  private updateCredentialFields(): void {
    const method = this.field('authMethod').value;
    this.get('#cloud-password-field').hidden = method !== 'password';
    this.get('#cloud-key-field').hidden = method !== 'publickey';
    this.get('#cloud-key-file-field').hidden = method !== 'publickey';
    this.field('privateKeyFile').disabled = method !== 'publickey';
    this.get('#cloud-keychain-field').hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令
    this.get('#cloud-key-passphrase-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.field('keychainId').required = method === 'keychain';
    if (method === 'keychain') void this.actions.keychain.load();
  }

  private showFormResult(message: string, ok: boolean): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  private async test(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    const value = (name: string) => this.field(name).value;
    const selection = value('authMethod');
    const method: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
    let password = method === 'password' ? value('password') : '';
    let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
    const keychainId = selection === 'keychain' ? value('keychainId') : '';
    let keyPassphrase = method === 'publickey' ? value('keyPassphrase') : '';

    this.busy = true;
    const testButton = this.get<HTMLButtonElement>('#test-cloud-host');
    const saveButton = this.get<HTMLButtonElement>('#save-cloud-host');
    testButton.disabled = true; saveButton.disabled = true;
    testButton.textContent = '测试中…';
    this.get('#host-form-error').hidden = true;
    try {
      // 编辑既有主机时凭据可以留空以沿用原凭据，这里取回已保存凭据做真实探测，
      // 保证测试与后续保存使用同一份凭据。
      const keepCredential = this.editing?.authMethod === method && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === this.editing.keychainId : !privateKey && !this.editing.keychainId);
      if (this.editing && keepCredential) {
        const saved = await hostCredentials(this.editing.id, this.editing.jumpHostId);
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      const result = await testConnection({
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod: method, fingerprint: value('fingerprint').trim(),
        jumpHostId: value('jumpHostId') || undefined,
        ...(method === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(method === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
      });
      const detail = result.ok && result.fingerprint ? `（服务器指纹 ${result.fingerprint}）` : '';
      this.showFormResult(`${result.message}${detail}`, result.ok);
    } catch (error) {
      this.showFormResult(error instanceof Error ? error.message : '测试失败。', false);
    } finally {
      this.busy = false;
      testButton.disabled = false; saveButton.disabled = false;
      testButton.textContent = '测试连接';
    }
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#save-cloud-host'); button.disabled = true; button.textContent = '加密保存中…';
    const value = (name: string) => this.field(name).value;
    const input: HostInput = {
      jumpHostId: value('jumpHostId'),
      name: value('name'), group: value('group'), host: value('host').trim(), port: Number(value('port')),
      username: value('username').trim(), authMethod: value('authMethod') === 'password' ? 'password' : 'publickey',
      fingerprint: value('fingerprint').trim(), initialCommand: value('initialCommand'), termType: value('termType'), encoding: value('encoding'),
    };
    if (value('authMethod') === 'keychain') input.keychainId = value('keychainId');
    else {
      const credential = input.authMethod === 'password' ? 'password' : 'privateKey';
      if (value(credential) || !this.editing || this.editing.authMethod !== input.authMethod || this.editing.keychainId) input[credential] = value(credential);
    }
    // 私钥口令留空表示沿用旧值；但若本次换了新私钥，留空就是「新私钥无口令」。
    if (input.authMethod === 'publickey') {
      const passphrase = value('keyPassphrase');
      if (passphrase || input.privateKey !== undefined) input.keyPassphrase = passphrase;
    }
    try {
      await saveHost(input, this.editing?.id);
      this.dialog.close(); await this.refresh();
    } catch (error) {
      this.get('#host-form-error').textContent = error instanceof Error ? error.message : '保存失败。';
      this.get('#host-form-error').hidden = false;
    } finally { this.busy = false; button.disabled = false; button.textContent = '加密保存'; }
  }
}
