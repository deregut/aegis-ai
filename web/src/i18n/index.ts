/**
 * Key-based message catalog + locale registry. English is the only shipped
 * locale. To add a locale: add a `locales/<code>.ts` file (and register it
 * in `registry`), no code changes elsewhere.
 */

export type LocaleCode = 'en';

const catalog: Record<string, Record<string, string>> = {
  en: {
    'app.name': 'Aegis AI',
    'app.tagline': 'Self-hosted AI agent workspace',
    'nav.chat': 'Chat',
    'nav.projects': 'Projects',
    'nav.agents': 'Agents',
    'nav.files': 'Files',
    'nav.kb': 'Knowledge Base',
    'nav.memory': 'Memory',
    'nav.skills': 'Skills',
    'nav.tools': 'Tools',
    'nav.mcp': 'MCP',
    'nav.console': 'Tasks & Group chats',
    'nav.schedules': 'Schedules',
    'nav.usage': 'Usage',
    'nav.vault': 'Secrets Vault',
    'nav.panel': 'Status',
    'nav.backup': 'Backup',
    'nav.settings': 'Settings',

    'chat.newConversation': 'New conversation',
    'chat.placeholder': 'Message Aegis AI…',
    'chat.send': 'Send',
    'chat.branch': 'Branch',
    'chat.regenerate': 'Regenerate',
    'chat.edit': 'Edit',
    'chat.exportMarkdown': 'Export Markdown',
    'chat.exportJson': 'Export JSON',
    'chat.stop': 'Stop',
    'chat.tool': 'Tool',
    'chat.reasoning': 'Reasoning',
    'chat.thinking': 'Thinking…',
    'chat.noConversation': 'Select or create a conversation',
    'chat.pin': 'Pin',
    'chat.unpin': 'Unpin',
    'chat.pinned': 'Pinned',
    'chat.systemPrompt': 'System prompt for this chat',
    'chat.systemPromptHint': 'Applied on top of the project and agent instructions, for every reply in this chat.',
    'chat.systemPromptPlaceholder': 'e.g. Answer briefly, in French.',
    'chat.systemPromptSaved': 'System prompt saved.',
    'chat.systemPromptActive': 'chat prompt',
    'chat.import': 'Import',
    'chat.importTitle': 'Import conversations (Aegis Markdown export or JSON)',
    'chat.imported': 'Imported {n} conversation(s).',

    'prompts.library': 'Prompts',
    'prompts.title': 'Prompt library',
    'prompts.empty': 'No saved prompts yet. Write one below, or save what is in the message box.',
    'prompts.insert': 'Insert',
    'prompts.saveCurrent': 'Save message box as prompt',
    'prompts.name': 'Title',
    'prompts.content': 'Prompt text',
    'prompts.new': 'New prompt',
    'prompts.confirmDelete': 'Delete this prompt?',

    'settings.appearance': 'Appearance',
    'settings.theme': 'Theme',
    'settings.theme.system': 'System (follow the device)',
    'settings.theme.light': 'Light',
    'settings.theme.dark': 'Dark',
    'settings.themeHint': 'Saved in this browser.',

    'projects.new': 'New project',
    'projects.name': 'Name',
    'projects.instructions': 'Instructions (system prompt)',
    'projects.defaultModel': 'Default model',
    'projects.permissionMode': 'Permission mode',
    'projects.permission.readonly': 'Read-only (no side effects)',
    'projects.permission.smart': 'Smart (approve risky tools)',
    'projects.permission.root': 'Root (no approvals)',

    'files.upload': 'Upload',
    'files.versions': 'Versions',
    'files.restore': 'Restore',
    'files.delete': 'Delete',
    'files.name': 'Name',
    'files.size': 'Size',
    'files.mime': 'Type',

    'kb.new': 'New knowledge base',
    'kb.ingest': 'Ingest',
    'kb.parsing': 'Parsing & chunking in browser…',
    'kb.uploadingDocs': 'Uploading PDF / Word files to extract their text…',

    'memory.global': 'Global',
    'memory.project': 'Project',
    'memory.conversation': 'Conversation',

    'skills.skillMd': 'SKILL.md content',

    'mcp.addServer': 'Add MCP server',
    'mcp.transport': 'Transport',
    'mcp.url': 'URL',
    'mcp.auth': 'Authentication',
    'mcp.auth.token': 'Bearer token (or none)',
    'mcp.auth.oauth': 'OAuth sign-in',
    'mcp.oauth.connect': 'Connect',
    'mcp.oauth.reconnect': 'Sign in again',
    'mcp.oauth.disconnect': 'Disconnect',
    'mcp.oauth.connected': 'Signed in with OAuth (tokens in Secrets Vault)',
    'mcp.oauth.notConnected': 'OAuth: not signed in yet',
    'mcp.oauth.clientId': 'Client ID (only if the server has no dynamic registration)',
    'mcp.oauth.clientSecret': 'Client secret (optional)',
    'mcp.oauth.redirectHint': 'Redirect URI to register with the provider:',
    'mcp.oauth.done': 'Signed in to the MCP server.',
    'mcp.oauth.failed': 'OAuth sign-in failed:',
    'mcp.oauth.useOAuth': 'Use OAuth sign-in',

    'console.agents': 'Agents',
    'console.tasks': 'Tasks',
    'console.groupChats': 'Group chats',
    'console.newAgent': 'New agent',
    'console.dispatch': 'Dispatch task',
    'console.newGroupChat': 'New group chat',
    'console.approvals': 'Approvals',

    'schedules.new': 'New schedule',
    'schedules.kind': 'Kind',
    'schedules.tz': 'Time zone',
    'schedules.cron': 'Cron expression',

    'usage.title': 'Usage & cost',
    'usage.dailyCap': 'Daily cap (USD)',
    'usage.monthlyCap': 'Monthly cap (USD)',
    'usage.warningPct': 'Warning %',

    'vault.newSecret': 'New secret',
    'vault.name': 'Name',
    'vault.kind': 'Kind',
    'vault.value': 'Value',
    'vault.allowedDomains': 'Allowed domains (comma-separated)',

    'panel.status': 'Status',
    'panel.db': 'Database',
    'panel.uptime': 'Uptime',
    'panel.counts': 'Counts',

    'backup.create': 'Create backup',
    'backup.restore': 'Restore',
    'backup.confirm': 'This replaces all current data. Continue?',

    'login.title': 'Sign in to Aegis AI',
    'login.password': 'Password',
    'login.submit': 'Sign in',

    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'common.close': 'Close',
    'common.add': 'Add',
    'common.search': 'Search',
    'common.loading': 'Loading…',
    'common.error': 'Error',
    'common.success': 'Success',
    'common.approve': 'Approve',
    'common.deny': 'Deny',
    'common.view': 'View',
    'common.download': 'Download',
    'common.copy': 'Copy',
    'common.execute': 'Execute',
    'common.toolRunning': 'Running…',
    'common.ok': 'OK',
  },
};

const registry: LocaleCode[] = ['en'];

let current: LocaleCode = 'en';

/** Translate a key. Falls back to 'en', then to the key itself. `{name}` placeholders are filled from `vars`. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const s = catalog[current]?.[key] ?? catalog.en[key] ?? key;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s;
}

export function setLocale(code: LocaleCode) {
  if (registry.includes(code)) current = code;
}

export { registry };
