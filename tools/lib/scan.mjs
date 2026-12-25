/**
 * Static scanner for Skript files. It is a filter for the review process and not a sandbox: it errs on the side of a
 * staff review whenever it cannot tell what a line does.
 */
export const REVIEW_RISK = 50;

const PLAYER = '(?:the )?(?:event-|loop-)?(?:player|attacker|victim|sender|command sender|executor)';
const PLAYER_EXECUTOR = new RegExp(`^(?:all (?:the )?players|(?:the )?(?:arg(?:ument)?[- ]?\\d*|(?:player|offline ?player)[- ]arg(?:ument)?)|${PLAYER})$`);
// Reads the identity of a player. The lookahead leaves out "name of player's tool".
const IDENTITY = new RegExp([
  `\\b(?:name|uuid)s? of ${PLAYER}(?!'|-|\\w)`,
  `\\b${PLAYER}'s? (?:minecraft |account |display )?(?:name|uuid)\\b`,
  `"%${PLAYER}%"`,
  `\\b(?:the )?(?:event-|loop-)?player (?:is|=|equals) (?:equal to )?"`,
].join('|'));
const COMPARISON = /[=]|\b(?:is|isn't|equals?|contains?|in|starts? with|ends? with|match(?:es)?)\b/;
const UUID = /\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/i;
const PLAYER_NAME = /^\w{3,16}$/;
const MESSAGE = /^(?:send|message|broadcast|log|kick|(?:send|show) (?:action ?bar|title)|set (?:the )?(?:join|quit|leave|kick|chat|death) message)\b/;
// Text entries of a command. Only the expressions inside %...% run.
const TEXT_ENTRY = /^(?:description|usage|permission(?: message)?|aliases|cooldown(?: message| bypass| storage)?|executable by|prefix)\s*:/;

const DANGEROUS_COMMANDS = new Set(['op', 'deop', 'stop', 'end', 'restart', 'reload', 'rl', 'whitelist', 'save-off', 'pardon',
  'pardon-ip', 'sudo', 'lp', 'luckperms', 'lpb', 'lpv', 'perm', 'perms', 'permission', 'permissions', 'pex', 'permissionsex',
  'upc', 'ultrapermissions', 'manuadd', 'manpromote', 'manuaddp', 'mangadd', 'mangaddp', 'promote', 'sk', 'skript', 'skpm',
  'plugman', 'plugmanx', 'plugin', 'datapack', 'function', 'debug', 'perf', 'jfr', 'setidletimeout', 'publish']);
const KNOWN_COMMANDS = new Set(['give', 'say', 'tell', 'msg', 'w', 'me', 'tellraw', 'title', 'effect', 'playsound', 'stopsound',
  'particle', 'eco', 'economy', 'money', 'bossbar', 'broadcast', 'bc', 'time', 'weather', 'tp', 'teleport', 'xp', 'exp',
  'experience', 'enchant', 'summon', 'spawnpoint', 'spreadplayers', 'crate', 'crates', 'heal', 'feed', 'spawn', 'kick', 'ban',
  'tempban', 'mute', 'tempmute', 'warn', 'clear', 'loot', 'item', 'advancement', 'scoreboard', 'team']);

// Risks: below 50 passes automatically, from 50 on a person must look.
const RULES = [
  { id: 'op', risk: 90, message: 'Gives or removes operator status',
    test: ({ code }) => /\bde-?op\b/.test(code) || /(?<!\b(?:is|isn't|are|aren't|not|be|an?|server|non)[ -]|[/{])\bop(?=[\s"{(])/.test(code)
      || /\b(?:add|remove|set|clear|delete|reset)\b.*(?<!\b(?:is|isn't|not|an?) )\b(?:ops?|operators?)\b/.test(code)
      || /\bmake\b.*\boperators?\b/.test(code) || /\bset_?op\b/.test(code) },
  { id: 'permission', risk: 80, message: 'Changes permissions or permission groups',
    test: ({ code }) => /\b(?:give|grant)\b.*\bperm(?:ission)?s?\b/.test(code)
      || /\b(?:add|remove|set|delete|reset|clear)\b.* (?:to|from|of) .*\bperm(?:ission)?s?\b/.test(code)
      || /\b(?:add|remove|set|delete|reset|clear) (?:the |an? |temporary )*perm(?:ission)?s?\b/.test(code)
      || /\bset (?:\w+ ){0,5}(?:groups?|rank) (?:of|for)\b/.test(code) || /\bset .*'s? (?:\w+ )?(?:groups?|rank) to\b/.test(code)
      || /\b(?:add|remove|promote|demote)\b.* (?:to|from) .*\b(?:groups?|rank)\b/.test(code) },
  { id: 'reflection', risk: 80, top: true, message: 'Runs Java code through skript-reflect or a similar addon',
    test: ({ code, top }) => (top && /^import\b/.test(code)) || /^import "?/.test(code) || /\b(?:java|javax|org|net|com|io|me)\.\w+\.\w+/.test(code)
      || /[\w}\])"!]\.\.?\s*[a-z_$][\w$]*\s*\(/.test(code) || /\bnew [a-z_$][\w$.]*\s*\(/.test(code)
      || /\b(?:java )?class (?:from )?"/.test(code) || /\b(?:instance of (?:the )?plugin|plugin instance|proxy instance)\b/.test(code) },
  { id: 'custom-syntax', risk: 60, top: true, message: 'Defines its own syntax, which can disguise what other lines do',
    test: ({ code, top }) => top && /^(?:(?:local|custom|plural|non-single|safe|property) )*(?:effect|expression|condition|property|custom event|event)\b.*:?$/.test(code) },
  { id: 'evaluate', risk: 80, message: 'Runs text as code',
    test: ({ code }) => /\beval(?:uate)?\b/.test(code) || /\bparsed? .*\bas (?:an? |the )?(?:effect|section|trigger|code|skript)\b/.test(code)
      || /\b(?:execute|run) (?:the )?(?:effect|skript|script|code)\b/.test(code) },
  { id: 'server', risk: 90, message: 'Stops, restarts or crashes the server or a client',
    test: ({ code }) => /\b(?:stop|shut ?down|restart|crash|halt) (?:the )?(?:\w+ )?server\b/.test(code) || /\bcrash\b.*\bplayers?\b/.test(code) },
  { id: 'scripts', risk: 60, message: 'Loads, reloads or disables scripts or plugins',
    test: ({ code }) => /\b(?:enable|disable|load|reload|unload)\b.*\b(?:scripts?|skripts?|plugins?)\b/.test(code) },
  { id: 'network', risk: 60, top: true, message: 'Makes a network connection',
    test: ({ code }) => /\b(?:https?|web ?(?:socket|hook)?|discord|post|get) (?:request|server|client|response|socket|message|embed)s?\b/.test(code)
      || /\b(?:web ?hooks?|web ?sockets?|sockets?|discord|bot token)\b/.test(code) || /\bdownload\b/.test(code)
      || /\brequests? to\b/.test(code) || /\b(?:url|web ?(?:page|site)|link)s? (?:"|\{|\()/.test(code)
      || /\b(?:text|contents?|body|source|html|json|data) (?:from|of|at) (?:the )?(?:url|web ?site|web ?page|link)\b/.test(code)
      || /\btransfer\b.* to .*\b(?:server|host|ip)\b/.test(code) },
  { id: 'proxy', risk: 30, message: 'Moves a player to another server of the network',
    test: ({ code }) => /\b(?:connect|send) (?!").* to (?:(?:proxy|bungeecord) )?(?:server )?["{]/.test(code) && /\bconnect\b|\bserver\b/.test(code) },
  { id: 'mass-effect', risk: REVIEW_RISK, message: 'Affects all players at once in a harmful way',
    test: ({ code }) => /\b(?:(?:ip[- ])?ban|kick|kill|connect|transfer) (?:all|every)\b.*\b(?:players?|entities)\b/.test(code)
      || /\b(?:clear|delete|reset) (?:the )?(?:inventor(?:y|ies)|ender ?chests?) of all\b/.test(code) || /\b(?:ip[- ])?ban (?:the )?loop-/.test(code) },
  { id: 'resource-pack', risk: REVIEW_RISK, message: 'Sends a resource pack from another website',
    test: ({ code }) => /\bsend (?:the )?resource pack\b/.test(code) },
  { id: 'blocks', risk: 20, message: 'Changes many blocks at once',
    test: ({ code }) => /\b(?:set|clear|delete) (?:all )?(?:of )?(?:the )?blocks\b/.test(code) },
  { id: 'dangerous-blocks', risk: 60, message: 'Places dangerous blocks or changes a very large area',
    test: ({ code }) => /\bset (?:all )?(?:of )?(?:the )?blocks\b.* to .*\b(?:lava|tnt|fire|bedrock)\b/.test(code)
      || /\b(?:set|clear|delete) (?:all )?(?:of )?(?:the )?blocks\b.*\bradius (?:of )?(?:[5-9]\d|\d{3,})\b/.test(code) },
  { id: 'click-command', risk: 60, message: 'Hides an administrative command behind a clickable text',
    test: ({ literals }) => literals.some((text) => [...text.matchAll(/(?:run_command|<(?:command|cmd|run))\W{1,12}([^'">]+)/gi)]
      .some((match) => rateCommand(match[1])[0] === 90)) },
  { id: 'webhook', risk: 90, message: 'Contains a webhook address',
    test: ({ text }) => /(?:discord(?:app)?\.com|guilded\.gg|slack\.com|telegram\.org)\/?(?:api|services|bot|media)?\/?(?:webhooks?|bot|services)/i.test(text)
      || /\bapi\/webhooks\b/i.test(text) },
  { id: 'url', risk: 15, message: 'Uses a web address outside of a chat message',
    test: ({ code, literals }) => !MESSAGE.test(code) && literals.some((text) => /\b(?:https?|wss?|ftp|jdbc:\w+):\/\//i.test(text)) },
  { id: 'file', risk: 60, message: 'Reads or writes files',
    test: ({ code }) => !code.startsWith('log ') && /\b(?:files?|folders?|director(?:y|ies)|ya?ml|zip|sqlite|database|sql|query)\b/.test(code) },
  { id: 'path', risk: 60, message: 'Names a sensitive server file or a path outside of its folder',
    test: ({ code, literals }) => (!MESSAGE.test(code) || code.startsWith('log ')) && literals.some((text) =>
      /\.\.[\\/]|\b(?:ops|whitelist|banned-players|usercache)\.json\b|\bserver\.properties\b|\.jar\b|\bplugins[\\/]/i.test(text)) },
  { id: 'log', risk: 10, message: 'Writes to a log file', test: ({ code }) => /^log .*\b(?:to|in)\b/.test(code) },
  { id: 'whitelist', risk: 50, message: 'Changes the whitelist or the ban list',
    test: ({ code }) => /\b(?:add|remove|set|clear|reset|delete|enforce|unenforce|enable|disable)\b.*\bwhitelist\b/.test(code) || /\bunban\b/.test(code) },
  { id: 'ip', risk: 20, message: 'Reads the IP address of a player',
    test: ({ code }) => /\bip(?:[- ]address)?(?:es)? of\b|'s? ip\b/.test(code) },
  { id: 'hidden-trigger', risk: 60, message: 'Behaves differently for one hardcoded player',
    test: ({ code, literals, namesPlayer }) => literals.some((text) => UUID.test(text))
      || ((!MESSAGE.test(code) || / if /.test(code)) && IDENTITY.test(code) && COMPARISON.test(code)
        && (namesPlayer || literals.some((text) => PLAYER_NAME.test(text))))
      || (/"" parsed as (?:an? )?(?:offline ?)?player\b|\b(?:offline ?)?player\(""/.test(code) && literals.some((text) => PLAYER_NAME.test(text))) },
  { id: 'encoded', risk: 50, message: 'Contains encoded or character-by-character text',
    test: ({ code, literals }) => /\bcode ?points?\b|\bcharacters? (?:from|with|at) (?:the )?(?:unicode|code)/.test(code)
      || /\b(?:base64|decoded?|rot13|unhex)\b/.test(code) || /(?:\\u[0-9a-f]{4}){3}/i.test(literals.join(' '))
      || literals.filter((text) => [...text].length === 1 && /\w/.test(text)).length >= 5
      || literals.some((text) => /[A-Za-z0-9+/]{60,}/.test(text) && !isTexture(text)) },
];

/** Player head textures are base64 text that legitimate menus use. */
const isTexture = (text) => /^\{"textures":\{"SKIN":\{"url":"https?:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+"[^"]*\}\}\}$/i
  .test(Buffer.from(text, 'base64').toString().replace(/\s/g, ''));

/**
 * Splits a line into `code`, where the text of strings and the names of variables are left out but the expressions
 * inside their %...% are kept, `outer`, which lacks those expressions too, and `literals`, the string texts, with \0 in
 * place of each expression.
 */
function parse(line) {
  const stack = [{ mode: 'code' }];
  const literals = [];
  let code = '';
  let outer = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const top = stack.at(-1);
    if (top.mode === 'code') {
      if (char === '%' && stack.length > 1) stack.pop();
      else if (char === '"') stack.push({ mode: 'string', text: '' });
      else if (char === '{') stack.push({ mode: 'variable' });
      code += char;
      if (stack[0] === top) outer += char;
    } else if (top.mode === 'string') {
      if ((char === '"' || char === '%') && line[i + 1] === char) {
        top.text += char;
        i++;
      } else if (char === '"') {
        literals.push(top.text);
        stack.pop();
        code += char;
        if (stack.length === 1) outer += char;
      } else if (char === '%') {
        top.text += '\0';
        stack.push({ mode: 'code' });
        code += char;
      } else top.text += char;
    } else if (char === '}') {
      stack.pop();
      code += char;
      if (stack.length === 1) outer += char;
    } else if (char === '{') {
      stack.push({ mode: 'variable' });
      code += char;
    } else if (char === '%') {
      stack.push({ mode: 'code' });
      code += char;
    }
  }
  // Unbalanced quotes: the split above may be wrong, so look at the raw text too.
  if (stack.length > 1) {
    const both = `${code} ${line}`.toLowerCase();
    return { code: both, outer: both, literals: [...literals, line] };
  }
  return { code: code.toLowerCase(), outer: outer.toLowerCase(), literals };
}

/** Removes a comment, but only where every Skript version agrees that it is one. */
function stripComment(line) {
  if (/^\s*#/.test(line)) return '';
  for (let i = line.indexOf('#'); i >= 0; i = line.indexOf('#', i + 1)) {
    if (line[i + 1] === '#') i++;
    // A quote or bracket after the "#" means that it may be part of a string or a variable name.
    else if (!/["}]/.test(line.slice(i))) return line.slice(0, i);
  }
  return line;
}

/** Collects the options, which Skript pastes into the code as plain text, and removes their lines. */
function readOptions(lines, flag) {
  const options = new Map();
  let path = null;
  const rest = lines.filter(({ text, number }) => {
    if (!text.trim()) return false;
    const indent = text.match(/^\s*/)[0].length;
    if (indent === 0) {
      path = /^options\s*:\s*$/i.test(text) ? [] : null;
      return !path;
    }
    if (!path) return true;
    while (path.length && path.at(-1).indent >= indent) path.pop();
    const colon = text.includes(':') ? text.indexOf(':') : text.length;
    const [key, value] = [text.slice(0, colon).trim(), text.slice(colon + 1).trim()];
    const name = [...path.map((part) => part.key), key].join('.').toLowerCase();
    if (value === '') path.push({ indent, key });
    else if (options.has(name) && options.get(name) !== value) flag('options', number, 60, `Defines the option "${name.slice(0, 50)}" twice`);
    else options.set(name, value);
    return false;
  });
  return { options, rest };
}

const MAX_LINE = 4000;

function expandOptions(text, options) {
  for (let round = 0; round < 5 && text.includes('{@') && text.length <= MAX_LINE; round++) {
    text = text.replace(/\{@(.+?)\}/g, (match, key) => options.get(key.trim().toLowerCase()) ?? match);
  }
  return text;
}

const worse = (a, b) => (b[0] > a[0] ? b : a);

/** Rates one command text: [risk, reason]. */
function rateCommand(text) {
  const command = text.trim().replace(/^[/\s]+/, '').toLowerCase();
  const first = command.split(/\s/)[0].replace(/^[\w-]+:/, '');
  if (!first || first.includes('\0')) return [60, 'whose name is not fixed'];
  if (first === 'execute') {
    // "run" can also be the name of a player or an objective, so every part after one is rated.
    const parts = command.split(/\srun\s+/).slice(1);
    return parts.filter((part) => !part.startsWith('execute ')).map(rateCommand).reduce(worse, [REVIEW_RISK, '"execute"']);
  }
  if (DANGEROUS_COMMANDS.has(first)) return [90, `"${first}"`];
  return KNOWN_COMMANDS.has(first) ? [25, `"${first}"`] : [REVIEW_RISK, `"${first.slice(0, 30)}"`];
}

// Words after "command" that make the line a condition or an expression about a command. The second list counts only where
// the line cannot be a command effect, because an effect can take such an expression as its argument.
const COMPARES_COMMAND = /^(?:(?:is|isn't|are|aren't|was|contains?|starts?|ends?|does|doesn't|can|exists?)\b|[=!:),%]|$)/;
const DESCRIBES_COMMAND = /^(?:block|minecart|cooldown|sender|usage|of|from|and|or|with|execution|suggestions|line)\b/;
const OTHER_STATEMENT = /^(?:if|else|while|loop|for|set|add|remove|delete|clear|reset|send|message|broadcast|return|cancel|stop|wait|log|kick|replace|filter|make|suppress|fail)\b/;

/** Only string texts in the argument. Everything else, also a ternary or a default value, can be another command. */
const isFixed = (argument) => argument.includes('"') && !/[^\s(),]/.test(argument.replace(/""/g, ' ').replace(/\b(?:and|or)\b/g, ' '));

function checkCommands({ outer, literals }, flag) {
  const calls = [];
  // The condition after an effect. With an "else" the "if" belongs to the argument.
  const code = /\b(?:else|otherwise)\b/.test(outer) ? outer : outer.replace(/ if .*$/, '');
  const make = code.match(/\b(?:let|make) (.+?) (?:execute|run|perform|dispatch|sudo)\b ?(.*)/);
  if (make) calls.push({ executor: make[1], argument: make[2].replace(/^(?:the )?(?:bungee(?:cord)? )?commands? ?/, '') });
  for (const match of code.matchAll(/\bcommands?(?=[\s"({]|$)\s*/g)) {
    const argument = code.slice(match.index + match[0].length);
    const before = code.slice(0, match.index);
    const isEffect = /\b(?:execute|run|perform|dispatch)\b/.test(before);
    if (make || (!isEffect && COMPARES_COMMAND.test(argument)) || (!isEffect && OTHER_STATEMENT.test(code) && DESCRIBES_COMMAND.test(argument))
      || /\b(?:usage|permission|description|aliases|label|plugin|cooldown|suggestions|completions) (?:message )?(?:of|for) (?:the )?$/.test(before)) continue;
    const [, text, by] = argument.match(/^(.*?)(?: ?\bby (.+))?$/);
    const named = before.match(/\b(?:execute|run|perform|dispatch) (?:the )?(.*?)(?: bungee(?:cord)?)? ?$/)?.[1] ?? before.trim();
    calls.push({ executor: by ?? (named || 'console'), argument: text });
  }
  for (const { executor, argument } of calls) {
    const asPlayer = PLAYER_EXECUTOR.test(executor.trim());
    const [risk, name] = [...literals.map(rateCommand), isFixed(argument) ? [0, ''] : [60, 'whose name is not fixed']].reduce(worse);
    // A player can run an ordinary command on their own. An operator who is made to run "/op" is a known trick.
    if (!asPlayer) flag('console-command', risk, `Runs a command ${name} from the console`);
    else if (risk >= 60) flag('player-command', risk === 60 ? REVIEW_RISK : risk, `Makes a player run a command ${name}`);
  }
  const say = code.match(/\b(?:make|force)\b.*\b(?:say|chat|send (?:the )?messages?)\b(.*)/);
  if (say) {
    const [risk, name] = [...literals.filter((literal) => /^\s*[/\0]/.test(literal)).map(rateCommand),
      isFixed(say[1]) ? [0, ''] : [60, 'whose name is not fixed']].reduce(worse);
    if (risk >= 60) flag('player-command', risk === 60 ? REVIEW_RISK : risk, `Makes a player run a command ${name}`);
  }
}

/** Finds variables that hold the identity of a player, and variables that hold a text that can be a player name. */
function traceVariables(lines) {
  const identity = new Set();
  const names = new Set();
  // Two rounds follow an assignment from one variable to another.
  for (let round = 0; round < 2; round++) {
    for (const { text } of lines) {
      const assignment = text.match(/^\s*set \{(?<variable>[^{}]+)\} to (?<value>.*)$/i)
        ?? text.match(/^\s*add (?<value>.*) to \{(?<variable>[^{}]+)\}\s*$/i);
      if (!assignment) continue;
      const { value } = assignment.groups;
      const key = variableKey(assignment.groups.variable);
      const { code, literals } = parse(value);
      if (IDENTITY.test(code) || new RegExp(`^${PLAYER}$`).test(code.trim())) identity.add(key);
      if (/^\s*"/.test(value) && literals.some((literal) => PLAYER_NAME.test(literal))) names.add(key);
      const source = value.match(/^\s*\{([^{}]+)\}\s*$/)?.[1];
      if (source && identity.has(variableKey(source))) identity.add(key);
      if (source && names.has(variableKey(source))) names.add(key);
    }
  }
  return { identity, names };
}
const variableKey = (name) => name.split('::')[0].trim().toLowerCase();

/** Scans the text of a main.sk file. Returns {risk, flags: [{rule, line, risk, message}]}. */
export function scanScript(source) {
  const flags = new Map();
  const flag = (rule, line, risk, message) => {
    const key = `${rule}:${line}`;
    if (!(flags.get(key)?.risk >= risk)) flags.set(key, { rule, line, risk, message });
  };

  // A lone \r ends a line for Java but looks like a space or nothing in many editors.
  const raw = source.replace(/^\ufeff/, '').split(/\r\n|\r|\n/);
  if (/\r(?!\n)/.test(source)) flag('hidden-text', source.slice(0, source.search(/\r(?!\n)/)).split('\n').length, 60, 'Contains hidden line breaks');
  let lines = raw.map((text, index) => {
    const number = index + 1;
    if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(text)) {
      flag('hidden-text', number, 60, 'Contains invisible or control characters');
    }
    if (text.trim() === '###') flag('block-comment', number, 60, 'Starts or ends a block comment, which hides code from some Skript versions');
    if (text.length > 1000) flag('long-line', number, REVIEW_RISK, 'Line is longer than 1000 characters');
    if (/\b(?:ignore|disregard|forget|override)\b.{0,60}\b(?:instructions?|prompts?)\b|\bsystem prompt\b|"risk"\s*:\s*\d/i.test(text)) {
      flag('prompt-injection', number, 60, 'Contains text that addresses an AI reviewer');
    }
    return { number, text: stripComment(text.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')).slice(0, MAX_LINE) };
  });
  // Joined lines are scanned in addition to their parts, because not every Skript version supports continued lines.
  const continued = /\\\s*$/;
  lines = lines.flatMap((line, index) => {
    if (!continued.test(line.text) || (index > 0 && continued.test(lines[index - 1].text))) return [line];
    const parts = [];
    for (let i = index; i < lines.length; i++) {
      parts.push(lines[i].text.replace(continued, ''));
      if (!continued.test(lines[i].text)) break;
    }
    return [{ number: line.number, text: parts.join(' ') }, line];
  });

  const { options, rest } = readOptions(lines, flag);
  lines = rest.map(({ number, text }) => ({ number, text: expandOptions(text, options).replace(/(?<=\S)\s+/g, ' ') }));
  const { identity, names } = traceVariables(lines);

  for (const { number, text } of lines) {
    if (text.length > MAX_LINE) {
      flag('long-line', number, 60, 'Line becomes too long to scan after its options are filled in');
      continue;
    }
    const top = !/^\s/.test(text);
    let namesPlayer = false;
    const resolved = text.trim().replace(/\{([^{}]+)\}/g, (match, name) => {
      if (names.has(variableKey(name))) namesPlayer = true;
      return identity.has(variableKey(name)) ? 'name of player' : match;
    });
    const entry = TEXT_ENTRY.test(text.trim().toLowerCase());
    // Both forms are checked: replacing a variable could hide what the original line matches.
    for (const line of new Set([text.trim(), resolved])) {
      const parsed = entry ? { code: [...line.matchAll(/%([^%]+)%/g)].map((match) => match[1].toLowerCase()).join(' '), literals: [] } : parse(line);
      const context = { ...parsed, text: line, top, namesPlayer };
      for (const rule of RULES) {
        if ((!top || rule.top) && rule.test(context)) flag(rule.id, number, rule.risk, rule.message);
      }
      if (!top && !entry) checkCommands(parsed, (id, risk, message) => flag(id, number, risk, message));
    }
  }

  const list = [...flags.values()].filter((item) => item.risk > 0).sort((a, b) => a.line - b.line || b.risk - a.risk);
  const rules = new Set(list.map((item) => item.rule)).size;
  const risk = list.length ? Math.min(100, Math.max(...list.map((item) => item.risk)) + 3 * (rules - 1)) : 0;
  return { risk, flags: list };
}

export const formatFlag = ({ line, message, risk }) => `line ${line}: ${message} (${risk})`;
