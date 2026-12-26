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

    'memory.global': 'Global',
    'memory.project': 'Project',
    'memory.conversation': 'Conversation',

    'skills.skillMd': 'SKILL.md content',

    'mcp.addServer': 'Add MCP server',
    'mcp.transport': 'Transport',
    'mcp.url': 'URL',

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

/** Translate a key. Falls back to 'en', then to the key itself. */
export function t(key: string): string {
  return catalog[current]?.[key] ?? catalog.en[key] ?? key;
}

export function setLocale(code: LocaleCode) {
  if (registry.includes(code)) current = code;
}

export { registry };
