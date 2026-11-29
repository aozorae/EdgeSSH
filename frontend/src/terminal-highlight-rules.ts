const RULES = {
  error: [
    /\b(?:ERROR|ERR|FATAL|CRITICAL|PANIC|[Ee]rror(?=:)|[Ff]atal(?=:))\b/,
    /(?:(?<=\[)|(?<=\blevel=))(?:error|fatal|critical)\b/,
    /\b(?:[Pp]ermission denied|[Aa]ccess denied|[Cc]onnection (?:refused|reset|timed out))\b/,
    /\b(?:[Nn]o such file or directory|[Cc]ommand not found|[Ss]egmentation fault)\b/,
    /\bHTTP(?:\/[123](?:\.\d)?)? +[45]\d\d\b/,
    /权限不足|拒绝访问|连接失败|连接超时|(?:错误|失败)(?=[：:])/,
  ],
  warning: [
    /\b(?:WARN(?:ING)?|[Ww]arn(?:ing)?(?=:)|DEPRECATED)\b/,
    /(?:(?<=\[)|(?<=\blevel=))warn(?:ing)?\b/,
    /警告/,
  ],
  success: [
    /\b(?:SUCCESS|PASSED|SUCCEEDED|[Ss]uccess(?=:))\b|\[ *OK *\]/,
    /\bHTTP(?:\/[123](?:\.\d)?)? +2\d\d\b/,
  ],
  info: [
    /\b(?:INFO|NOTICE|[Ii]nfo(?=:))\b/,
    /(?:(?<=\[)|(?<=\blevel=))(?:info|notice)\b/,
    /\bHTTP(?:\/[123](?:\.\d)?)? +3\d\d\b/,
  ],
  timestamp: [
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/,
    /\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/,
  ],
  address: [
    /\bhttps?:\/\/[^\s<>"'`]+(?<![.,;:!?)}])/,
    /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?(?!\w|\.\d|:\d)/,
  ],
  path: [/(?<![\p{L}\p{N}\p{M}_./:~@-])(?:~\/|\.\.?\/|\/)(?:[\p{L}\p{N}\p{M}_.@%+=~-]+\/)*[\p{L}\p{N}\p{M}_.@%+=~-]+\/?/u],
};

export type HighlightKind = keyof typeof RULES;

export interface HighlightMatch {
  start: number;
  end: number;
  kind: HighlightKind;
}

const kinds = Object.keys(RULES) as HighlightKind[];

// 合并规则按从左到右匹配，遇到同一起点时按声明顺序取舍，例如时间戳整体覆盖其中的时分秒。
const pattern = new RegExp(kinds.map((kind) => `(?<${kind}>${RULES[kind].map((rule) => rule.source).join('|')})`).join('|'), 'gu');

export function matchTerminalHighlights(text: string): HighlightMatch[] {
  return Array.from(text.matchAll(pattern), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    kind: kinds.find((kind) => match.groups![kind] !== undefined)!,
  }));
}
