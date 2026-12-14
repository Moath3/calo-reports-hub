import { Routes, Route, Navigate } from "react-router-dom";
import { useAuth } from "./contexts/AuthContext";
import Layout from "./components/Layout";
import LoginPage from "./pages/LoginPage";
import DashboardPage from "./pages/DashboardPage";
import NewReportPage from "./pages/NewReportPage";
import ReportsHub from "./pages/ReportsHub";
import ReportEditorPage from "./pages/ReportEditorPage";
import ReportPreviewPage from "./pages/ReportPreviewPage";
import TemplatesPage from "./pages/TemplatesPage";
import SettingsPage from "./pages/SettingsPage";
import GuidePage from "./pages/GuidePage";
import ZeltLeavePage from "./pages/ZeltLeavePage";
import ZeltAuditPage from "./pages/ZeltAuditPage";
import TimeAttendancePage from "./pages/TimeAttendancePage";
import MobilityPage from "./pages/MobilityPage";
import ZeltReportPage from "./pages/ZeltReportPage";
import EntityAdminsPage from "./pages/EntityAdminsPage";
import ActivityPage from "./pages/ActivityPage";
import AssistantPage from "./pages/AssistantPage";
import SheetMergePage from "./pages/SheetMergePage";

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen w-screen bg-gray-50">
        <div className="flex flex-col items-center gap-3">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-green-500 border-t-transparent" />
          <span className="text-sm text-gray-500">Loading...</span>
        </div>
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return children;
}

function AdminRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'admin') return <Navigate to="/" replace />;
  return children;
}

// People-tools tier: HR + admin (salary/hygiene/mobility/entity tools).
function HrRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'admin' && user.role !== 'hr') return <Navigate to="/" replace />;
  return children;
}

function PublicRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen w-screen bg-gray-50">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-green-500 border-t-transparent" />
      </div>
    );
  }
  if (user) return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<PublicRoute><LoginPage /></PublicRoute>} />
      <Route element={<ProtectedRoute><Layout /></ProtectedRoute>}>
        <Route index element={<DashboardPage />} />
        <Route path="new" element={<NewReportPage />} />
        <Route path="reports" element={<ReportsHub />} />
        <Route path="reports/:id" element={<ReportEditorPage />} />
        <Route path="reports/:id/preview" element={<ReportPreviewPage />} />
        <Route path="templates" element={<TemplatesPage />} />
        <Route path="zelt-report" element={<ZeltReportPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="guide" element={<GuidePage />} />
        <Route path="leave-balances" element={<ZeltLeavePage />} />
        <Route path="time-attendance" element={<TimeAttendancePage />} />
        <Route path="data-hygiene" element={<HrRoute><ZeltAuditPage /></HrRoute>} />
        <Route path="mobility" element={<HrRoute><MobilityPage /></HrRoute>} />
        <Route path="assistant" element={<HrRoute><AssistantPage /></HrRoute>} />
        <Route path="sheet-merge" element={<SheetMergePage />} />
        <Route path="entity-admins" element={<HrRoute><EntityAdminsPage /></HrRoute>} />
        <Route path="activity" element={<AdminRoute><ActivityPage /></AdminRoute>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
