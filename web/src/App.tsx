import { useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { api } from './api/client';
import LoginPage from './pages/Login';
import ChatPage from './pages/Chat';
import ProjectsPage from './pages/Projects';
import FilesPage from './pages/Files';
import AgentsPage from './pages/Agents';
import ToolsPage from './pages/Tools';
import KnPage from './pages/KnowledgeBase';
import MemoryPage from './pages/Memory';
import SkillsPage from './pages/Skills';
import McpPage from './pages/Mcp';
import ConsolePage from './pages/Console';
import SchedulesPage from './pages/Schedules';
import UsagePage from './pages/Usage';
import VaultPage from './pages/Vault';
import PanelPage from './pages/Panel';
import BackupPage from './pages/Backup';
import SettingsPage from './pages/Settings';
import Layout from './components/Layout';

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const loc = useLocation();

  useEffect(() => {
    if (loc.pathname === '/login') {
      setAuthed(false);
      return;
    }
    api('/auth/me')
      .then(() => setAuthed(true))
      .catch(() => setAuthed(false));
  }, []);

  if (authed === null) {
    return <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>…</div>;
  }

  if (!authed && loc.pathname !== '/login') return <Navigate to="/login" />;

  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<Layout />}>
        <Route index element={<Navigate to="/chat" />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="chat/:conversationId" element={<ChatPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="tools" element={<ToolsPage />} />
        <Route path="files" element={<FilesPage />} />
        <Route path="kb" element={<KnPage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="mcp" element={<McpPage />} />
        <Route path="console" element={<ConsolePage />} />
        <Route path="schedules" element={<SchedulesPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="vault" element={<VaultPage />} />
        <Route path="panel" element={<PanelPage />} />
        <Route path="backup" element={<BackupPage />} />
        <Route path="settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/chat" />} />
    </Routes>
  );
}
