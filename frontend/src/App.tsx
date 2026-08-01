import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { LiveProvider, useLive } from "./live";
import CredentialsPage from "./pages/CredentialsPage";
import ProjectsPage from "./pages/ProjectsPage";
import RunDetailPage from "./pages/RunDetailPage";
import SkillsPage from "./pages/SkillsPage";
import TasksPage from "./pages/TasksPage";
import { ConnDot } from "./ui";

function TopBar() {
  const live = useLive();
  return (
    <header className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950/80 backdrop-blur">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-3">
        <Link to="/" className="flex items-center gap-2">
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-emerald-500 font-bold text-slate-950">V</span>
          <span className="font-semibold">vecnavec Orchestrator</span>
        </Link>
        <div className="flex items-center gap-4">
          <Link to="/skills" className="text-sm text-slate-400 hover:text-slate-200">
            Skills
          </Link>
          <Link to="/credentials" className="text-sm text-slate-400 hover:text-slate-200">
            Credentials
          </Link>
          <ConnDot connected={live.connected} />
        </div>
      </div>
    </header>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <LiveProvider>
        <TopBar />
        <main>
          <Routes>
            <Route path="/" element={<ProjectsPage />} />
            <Route path="/skills" element={<SkillsPage />} />
            <Route path="/credentials" element={<CredentialsPage />} />
            <Route path="/projects/:id" element={<TasksPage />} />
            <Route path="/projects/:id/tasks/:taskId" element={<RunDetailPage />} />
          </Routes>
        </main>
      </LiveProvider>
    </BrowserRouter>
  );
}
