import { lazy, Suspense } from "react";
import { Routes, Route, useLocation } from "react-router-dom";
import Nav from "./components/Nav";
import ErrorBoundary from "./components/ErrorBoundary";
import Footer from "./components/Footer";
import { ToastProvider } from "./components/Toast";
import Home from "./pages/Home";
import MarketsPage from "./pages/MarketsPage";
import ContractsPage from "./pages/ContractsPage";
import EventPage from "./pages/EventPage";
import BettingPage from "./pages/BettingPage";
import SettingsPage from "./pages/SettingsPage";
import ReferralsPage from "./pages/ReferralsPage";
import ProfilePage from "./pages/ProfilePage";
import MarketPage from "./pages/MarketPage";
import DisputesPage from "./pages/DisputesPage";
import NotFound from "./pages/NotFound";

const ContractPage = lazy(() => import("./pages/ContractPage"));
const WalletPage = lazy(() => import("./pages/WalletPage"));
const BettingPage = lazy(() => import("./pages/BettingPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const ReferralsPage = lazy(() => import("./pages/ReferralsPage"));
const ProfilePage = lazy(() => import("./pages/ProfilePage"));
const DisputeDetailPage = lazy(() => import("./pages/DisputeDetailPage"));

function PageSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="Loading page"
      style={{ minHeight: "60vh", display: "flex", flexDirection: "column", gap: 16 }}
    >
      <span
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          overflow: "hidden",
          clip: "rect(0 0 0 0)",
          whiteSpace: "nowrap",
        }}
      >
        Loading…
      </span>
      <div
        aria-hidden="true"
        style={{ height: 32, width: "40%", borderRadius: 6, background: "rgba(127,127,127,0.15)" }}
      />
      <div
        aria-hidden="true"
        style={{ height: 160, width: "100%", borderRadius: 8, background: "rgba(127,127,127,0.1)" }}
      />
      <div
        aria-hidden="true"
        style={{ height: 160, width: "100%", borderRadius: 8, background: "rgba(127,127,127,0.1)" }}
      />
    </div>
  );
}

export default function App() {
  const location = useLocation();

  return (


    <div className="app">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <Nav />
      <ErrorBoundary resetKey={location.pathname}>
        <main id="main-content" tabIndex={-1} style={{ maxWidth: 1100, margin: "0 auto", padding: "24px 16px" }}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/markets" element={<MarketsPage />} />
            <Route path="/contracts" element={<ContractsPage />} />
            <Route path="/contract/:id" element={<ContractPage />} />
            <Route path="/wallet/:address" element={<WalletPage />} />
            <Route path="/event/:seq" element={<EventPage />} />
                        <Route path="/bet" element={<BettingPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/referrals" element={<ReferralsPage />} />
            <Route path="/profile" element={<ProfilePage />} />
            <Route path="/profile/:address" element={<ProfilePage />} />
            <Route path="/markets" element={<MarketsPage />} />
            <Route path="/market/:id" element={<MarketPage />} />
                        <Route path="/disputes" element={<DisputesPage />} />
            <Route path="/disputes/:marketId" element={<DisputeDetailPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </main>
      </ErrorBoundary>
      <Footer />
    </div>


  );
}
