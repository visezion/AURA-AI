import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { ApiError } from "./api/client";
import { AuthProvider, useAuth } from "./auth/AuthProvider";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ToastProvider } from "./components/Toast";
import { Button, Skeleton } from "./components/ui";
import { InviteAccept } from "./features/auth/InviteAccept";
import { Onboarding } from "./features/auth/Onboarding";
import { SessionError, SignIn } from "./features/auth/SignIn";
import { CommandCenter } from "./features/home/CommandCenter";
import { ContentDetailPage } from "./features/content/ContentDetailPage";
import { ContentListPage } from "./features/content/ContentListPage";
import { AdminPage } from "./features/admin/AdminPage";
import { useAdminProbe } from "./features/admin/api";
import { AnalyticsHub } from "./features/analytics/AnalyticsHub";
import { CampaignDetailPage } from "./features/campaigns/CampaignDetailPage";
import { CampaignsPage } from "./features/campaigns/CampaignsPage";
import { EmailPage } from "./features/email/EmailPage";
import { EmailSettings } from "./features/email/EmailSettings";
import { ContactDetailPage } from "./features/leads/ContactDetailPage";
import { LeadsPage } from "./features/leads/LeadsPage";
import { CompetitorsPage, MarketIntelligencePage, SeoPage } from "./features/research/ResearchPages";
import { BillingSettings, SupportAccessSettings } from "./features/settings/BillingSettings";
import { CalendarPage } from "./features/publishing/CalendarPage";
import { ChannelsSettings } from "./features/settings/ChannelsSettings";
import { ProductDetailPage } from "./features/products/ProductDetailPage";
import { ProductsPage } from "./features/products/ProductsPage";
import { ConnectionsPage } from "./features/settings/connections/ConnectionsPage";
import { AccessTokensSettings } from "./features/settings/AccessTokensSettings";
import { AiSettings } from "./features/settings/AiSettings";
import { EmergencySettings } from "./features/settings/EmergencySettings";
import { ActivitySettings } from "./features/oversight/ActivitySettings";
import { SystemSettings } from "./features/oversight/SystemSettings";
import { MembersSettings } from "./features/settings/MembersSettings";
import { SettingsLayout } from "./features/settings/SettingsLayout";
import { WorkspacesSettings } from "./features/settings/WorkspacesSettings";
import { NOT_AVAILABLE } from "./modules";
import { AppShell } from "./routes/AppShell";
import { NotAvailable } from "./routes/NotAvailable";
import { TenancyProvider, useTenancy } from "./tenancy/TenancyProvider";
import { ThemeProvider } from "./theme/ThemeProvider";

export function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: (count, error) => count < 2 && (!(error instanceof ApiError) || error.status === 0 || error.status >= 500),
      },
      mutations: { retry: false },
    },
  });
}

function Loading() {
  return <main className="landing" id="main"><div className="landing-card"><Skeleton lines={3} label="Loading AURA" /></div></main>;
}

function Gate() {
  const { state, reload } = useAuth();
  if (state.status === "loading") return <Loading />;
  if (state.status === "error") return <SessionError error={state.error} onRetry={reload} />;
  if (state.status === "unauthenticated") {
    const onInvite = window.location.pathname.startsWith("/invite/");
    return <SignIn message={onInvite ? "Sign in to accept your invitation. You will return to this page afterwards." : undefined} returnTo={onInvite ? window.location.pathname : undefined} />;
  }
  return (
    <TenancyProvider
      loading={<Loading />}
      failed={(retry) => <main className="landing" id="main"><div className="landing-card" role="alert"><h1>Could not load your workspaces</h1><Button variant="primary" onClick={retry}>Try again</Button></div></main>}
    >
      <AuthedRoutes />
    </TenancyProvider>
  );
}

/** The admin console exists only when the admin API answers; 404 admin_disabled, 403 and 401 all mean "not for this user". */
function AdminGate() {
  const probe = useAdminProbe();
  if (probe.isPending) return <Skeleton lines={3} label="Checking platform access" />;
  if (probe.isError) return <Navigate to="/" replace />;
  return <AdminPage />;
}

function AuthedRoutes() {
  const { active } = useTenancy();
  return (
    <Routes>
      <Route path="/invite/:token" element={<InviteAccept />} />
      {!active ? (
        <Route path="*" element={<Onboarding />} />
      ) : (
        <Route element={<AppShell />}>
          <Route index element={<CommandCenter />} />
          <Route path="content" element={<ContentListPage />} />
          <Route path="content/:contentId" element={<ContentDetailPage />} />
          <Route path="calendar" element={<CalendarPage />} />
          <Route path="analytics" element={<AnalyticsHub />} />
          <Route path="campaigns" element={<CampaignsPage />} />
          <Route path="campaigns/:campaignId" element={<CampaignDetailPage />} />
          <Route path="market-intelligence" element={<MarketIntelligencePage />} />
          <Route path="competitors" element={<CompetitorsPage />} />
          <Route path="seo" element={<SeoPage />} />
          <Route path="leads" element={<LeadsPage />} />
          <Route path="leads/contacts/:contactId" element={<ContactDetailPage />} />
          <Route path="email" element={<EmailPage />} />
          <Route path="admin" element={<AdminGate />} />
          <Route path="products" element={<ProductsPage />} />
          <Route path="products/:productId" element={<ProductDetailPage />} />
          <Route path="settings" element={<SettingsLayout />}>
            <Route index element={<Navigate to="connections" replace />} />
            <Route path="connections" element={<ConnectionsPage />} />
            <Route path="workspaces" element={<WorkspacesSettings />} />
            <Route path="members" element={<MembersSettings />} />
            <Route path="ai" element={<AiSettings />} />
            <Route path="channels" element={<ChannelsSettings />} />
            <Route path="email" element={<EmailSettings />} />
            <Route path="billing" element={<BillingSettings />} />
            <Route path="support-access" element={<SupportAccessSettings />} />
            <Route path="access-tokens" element={<AccessTokensSettings />} />
            <Route path="emergency" element={<EmergencySettings />} />
            <Route path="activity" element={<ActivitySettings />} />
            <Route path="system" element={<SystemSettings />} />
          </Route>
          {NOT_AVAILABLE.map((m) => <Route key={m.key} path={m.path.slice(1)} element={<NotAvailable module={m} />} />)}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      )}
    </Routes>
  );
}

export function App() {
  const [client] = useState(makeQueryClient);
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <BrowserRouter>
            <ToastProvider>
              <AuthProvider>
                <Gate />
              </AuthProvider>
            </ToastProvider>
          </BrowserRouter>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
