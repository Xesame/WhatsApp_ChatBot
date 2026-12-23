import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { AdminShell } from './AdminShell.tsx';
import { Listing } from './firm/Listing.tsx';
import { Saved } from './firm/Saved.tsx';
import { Search } from './firm/Search.tsx';
import { DashboardShell } from './firm/Shell.tsx';
import { Team } from './firm/Team.tsx';
import { DuplicatesPage } from './pages/Duplicates.tsx';
import { useConfig } from './config.ts';
import { Entities } from './pages/Entities.tsx';
import { Firms } from './pages/Firms.tsx';
import { Groups } from './pages/Groups.tsx';
import { Jobs } from './pages/Jobs.tsx';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { Review } from './pages/Review.tsx';
import { SetPassword } from './pages/SetPassword.tsx';
import { Settings } from './pages/Settings.tsx';
import { TestMessagePage } from './pages/TestMessage.tsx';
import { WhatsApp } from './pages/WhatsApp.tsx';
import { StagingLabel } from './StagingLabel.tsx';
import { ErrorNote, Loading } from './ui.tsx';

// Two apps in one: the firm dashboard under /app (Arabic or English) and the
// owner's admin console at / (English). Firm users never see the console.
// With FIRM_DASHBOARD=off (the default) the firm-only pages (Firms, saved searches,
// team) are not routed: they fall through to the console. The listing search and
// listing pages under /app stay, as the owner's Listings browser. The code stays.
export function App() {
  const config = useConfig();
  if (config.isPending)
    return (
      <div className="p-8">
        <Loading />
      </div>
    );
  if (config.error)
    return (
      <div className="p-8">
        <ErrorNote error={config.error} />
      </div>
    );
  const firmDashboard = config.data.firmDashboard;
  return (
    <BrowserRouter>
      {config.data.staging && <StagingLabel />}
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/set-password" element={<SetPassword />} />
        <Route path="/app" element={<DashboardShell />}>
          <Route index element={<Search />} />
          <Route path="listings/:id" element={<Listing />} />
          {firmDashboard && <Route path="saved" element={<Saved />} />}
          {firmDashboard && <Route path="team" element={<Team />} />}
          {!firmDashboard && <Route path="*" element={<Navigate to="/app" replace />} />}
        </Route>
        <Route element={<AdminShell />}>
          <Route index element={<Overview />} />
          {firmDashboard && <Route path="firms" element={<Firms />} />}
          <Route path="whatsapp" element={<WhatsApp />} />
          <Route path="groups" element={<Groups />} />
          <Route path="review" element={<Review />} />
          <Route path="duplicates" element={<DuplicatesPage />} />
          <Route path="names" element={<Entities />} />
          <Route path="jobs" element={<Jobs />} />
          <Route path="test-message" element={<TestMessagePage />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
