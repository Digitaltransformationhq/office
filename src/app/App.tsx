import React, { useState, useEffect, useRef } from 'react';
import { Sidebar } from './components/Sidebar';
import { Navbar } from './components/Navbar';
import { PartnerDashboard } from './components/PartnerDashboard';
import { AdminDashboard } from './components/AdminDashboard';
import { TeamLeaderDashboard } from './components/TeamLeaderDashboard';
import { TeamMemberDashboard } from './components/TeamMemberDashboard';
import { ClientDashboard } from './components/ClientDashboard';
import { InitializeData } from './components/InitializeData';
import { Login } from './components/Login';
import { ForgotPassword } from './components/ForgotPassword';
import { Settings } from './components/Settings';
import { TaskMIS } from './components/TaskMIS';
import { TeamTasks } from './components/TeamTasks';
import { Billing } from './components/Billing';
import { CalendarManagement } from './components/CalendarManagement';
import { LoginHistoryAdmin } from './components/LoginHistoryAdmin';
import { ApprovalQueue } from './components/ApprovalQueue';
import { LeaveManagement } from './components/LeaveManagement';
import { AnnouncementManagement } from './components/AnnouncementManagement';
import { AnnouncementsView } from './components/AnnouncementsView';
import { ImportantDatesBar } from './components/ImportantDatesBar';
import { UrgentAlertOverlay } from './components/UrgentAlertOverlay';
import { MyInquiries } from './components/MyInquiries';
import { InquiryManagement } from './components/InquiryManagement';
import { ToastProvider } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Reports } from './components/Reports';
import { ClientManagement } from './components/ClientManagement';
import { GSTCompliance } from './components/GSTCompliance';
import { ITRRegister } from './components/ITRRegister';
import { Accounting } from './components/Accounting';
import { enablePush, pushPermission } from './services/push';
import { viewForType, typeFromUrl, NOTIF_PARAM } from './utils/notifications';
import { canAccessClients, canAccessGstCompliance, canAccessIncomeTax, canAccessDocsManager, canAccessClientUploads } from './utils/roles';
import { isApproverRole } from './utils/roles';
import { RevenueShare } from './components/RevenueShare';
import { ClientApprovalQueue } from './components/ClientApprovalQueue';
import { DocumentMovementManager } from './components/DocumentMovementManager';
import { ClientUploads } from './components/ClientUploads';
import { DocumentVault } from './components/DocumentVault';
import { ViewingAsBanner } from './components/ViewingAsBanner';
import { currentUser, isViewingMember, signedInUser, startViewing, stopViewing, clearSessionToken, onSessionEnded } from './utils/session';

interface User {
  id: string;
  name: string;
  email: string;
  role: string;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [activeView, setActiveView] = useState<string>('');
  const [clientToOpen, setClientToOpen] = useState<string | null>(null);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [signInNotice, setSignInNotice] = useState('');
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);

  // Refs so the (once-registered) popstate handler always reads current values.
  const activeViewRef = useRef(activeView);
  const sidebarOpenRef = useRef(isMobileSidebarOpen);
  useEffect(() => { activeViewRef.current = activeView; }, [activeView]);
  useEffect(() => { sidebarOpenRef.current = isMobileSidebarOpen; }, [isMobileSidebarOpen]);

  // Helper function to extract numeric ID from user ID format (e.g., "user:2" -> 2)
  const extractNumericId = (userId: string): number => {
    // If userId is in format "user:X", extract X
    if (userId.includes(':')) {
      const parts = userId.split(':');
      const numericPart = parseInt(parts[1]);
      return isNaN(numericPart) ? 0 : numericPart;
    }
    // Otherwise try to parse directly
    const parsed = parseInt(userId);
    return isNaN(parsed) ? 0 : parsed;
  };

  useEffect(() => {
    const savedUser = currentUser();
    if (savedUser) {
      setUser(savedUser);
      setActiveView(savedUser.role);
    }
  }, []);

  const handleLogin = (loggedInUser: User) => {
    stopViewing();
    setSignInNotice('');
    setUser(loggedInUser);
    setActiveView(loggedInUser.role);
    localStorage.setItem('kaps_user', JSON.stringify(loggedInUser));
  };

  // Auto-enable browser push once a user is active (asks for permission the
  // first time only; if already granted it silently refreshes the subscription).
  useEffect(() => {
    if (!user?.id || isViewingMember()) return;
    if (pushPermission() === 'unsupported') return;
    enablePush(user.id).catch(() => { /* best-effort */ });
  }, [user?.id]);

  const handleLogout = () => {
    setUser(null);
    setActiveView('');
    stopViewing();
    localStorage.removeItem('kaps_user');
    clearSessionToken();
  };

  // The server no longer accepts this sign-in: a week has passed, or the password
  // or the account changed.
  useEffect(() => onSessionEnded(() => {
    handleLogout();
    setSignInNotice('Please sign in again to continue.');
  }), []);

  // Admin opens a member's account, to see and edit, after the server has checked the
  // admin's password and recorded it (OpenAccountModal).
  const viewing = !!user && isViewingMember();
  const openAccount = (member: User) => {
    if (user?.role !== 'admin' || viewing) return;
    startViewing(member, user.id);
    setClientToOpen(null);
    setUser(member);
    setActiveView(member.role);
  };
  const returnToAdmin = () => {
    stopViewing();
    const admin = signedInUser();
    setClientToOpen(null);
    setUser(admin);
    setActiveView(admin ? 'team-tasks' : '');
  };

  // Navigate to a view and record it in browser history so the mobile / browser
  // Back button walks back through visited sections instead of closing the app.
  const navigateTo = (view: string) => {
    if (view === activeViewRef.current) return;
    setActiveView(view);
    if (typeof window !== 'undefined') {
      window.history.pushState({ view }, '');
    }
  };

  const openClientMaster = (clientId: string) => {
    if (!canAccessClients(user)) return;
    setClientToOpen(clientId);
    navigateTo('clients');
  };

  const handleViewChange = (view: string) => {
    // Prevent users from switching to other roles
    // Only allow navigation to feature views or their own role dashboard
    const roleViews = ['partner', 'admin', 'director', 'team-leader', 'team-member', 'client',];

    if (roleViews.includes(view)) {
      // If trying to switch to a role view, only allow if it's their own role
      if (view === user?.role) {
        navigateTo(view);
      }
      // Silently ignore attempts to switch to other roles
      return;
    }

    // Allow navigation to feature views (settings, tasks, etc.)
    navigateTo(view);
  };

  // Sync the phone / browser Back button with in-app navigation. Without this,
  // a Back press hits the empty browser history and closes the site entirely.
  useEffect(() => {
    if (!user || typeof window === 'undefined') return;

    // Seed the root entry (the user's dashboard) so the first Back press lands here.
    window.history.replaceState({ view: activeViewRef.current || user.role, root: true }, '');

    const handlePop = (event: PopStateEvent) => {
      // If the mobile sidebar is open, a Back press should just close it —
      // re-add an entry so we don't fall through and exit the app.
      if (sidebarOpenRef.current) {
        setIsMobileSidebarOpen(false);
        window.history.pushState({ view: activeViewRef.current }, '');
        return;
      }
      const state = event.state as { view?: string } | null;
      setActiveView(state?.view || user.role);
    };

    window.addEventListener('popstate', handlePop);
    return () => window.removeEventListener('popstate', handlePop);
  }, [user]);

  // A push click on a cold start opens the app at /?notif=<type>. Resolve it
  // once we know who's logged in, then strip the param so a later refresh
  // doesn't silently re-navigate. Keeps the history state the effect above
  // seeded — only the query string goes.
  useEffect(() => {
    if (!user || typeof window === 'undefined') return;
    const type = new URLSearchParams(window.location.search).get(NOTIF_PARAM);
    if (!type) return;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    const view = viewForType(type);
    if (view) handleViewChange(view);
  }, [user]);

  // A push click while the app is already open: the service worker can't change
  // a focused tab's URL, so it messages us the destination instead.
  useEffect(() => {
    if (!user || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'notification-click') return;
      const type = typeFromUrl(event.data.url || '');
      const view = type ? viewForType(type) : null;
      if (view) handleViewChange(view);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [user]);

  // The same, for a notification tapped in the mobile app (mobile/src/push.ts).
  useEffect(() => {
    if (!user || typeof window === 'undefined') return;
    const onTap = (event: Event) => {
      const type = typeFromUrl((event as CustomEvent).detail?.url || '');
      const view = type ? viewForType(type) : null;
      if (view) handleViewChange(view);
    };
    window.addEventListener('kaps-notification-click', onTap);
    return () => window.removeEventListener('kaps-notification-click', onTap);
  }, [user]);

  const renderDashboard = () => {
    switch (activeView) {
      // A director runs the firm exactly as a partner does, so the two share a

      // dashboard rather than having a copy made that drifts out of step.

      case 'director':

      case 'partner':
        // Only show partner dashboard if user is actually a partner
        if (user?.role === 'partner' || user?.role === 'director') {
          return <PartnerDashboard user={user || undefined} />;
        }
        return renderDefaultDashboard();
      case 'admin':
        // Only show admin dashboard if user is actually an admin
        if (user?.role === 'admin') {
          return <AdminDashboard user={user || undefined} />;
        }
        return renderDefaultDashboard();
      case 'team-leader':
        // Only show team-leader dashboard if user is actually a team-leader
        if (user?.role === 'team-leader') {
          return <TeamLeaderDashboard user={user || undefined} />;
        }
        return renderDefaultDashboard();
      case 'team-member':
        // Only show team-member dashboard if user is actually a team-member
        if (user?.role === 'team-member') {
          return <TeamMemberDashboard user={user || undefined} />;
        }
        return renderDefaultDashboard();
      case 'client':
        // Only show client dashboard if user is actually a client
        if (user?.role === 'client') {
          return <ClientDashboard />;
        }
        return renderDefaultDashboard();
      case 'initialize':
        return <InitializeData />;
      case 'settings':
        return user ? <Settings user={user} /> : null;
      case 'task-mis':
        return user ? <TaskMIS user={user} /> : null;
      case 'team-tasks':
        return <TeamTasks user={user || undefined} onOpenAccount={viewing ? undefined : openAccount} />;
      case 'billing':
        return <Billing user={user || undefined} />;
      case 'billing-reports':
        // Merged into Reports (Billing Records tab)
        setActiveView('reports');
        return null;
      case 'users':
        // Users are now managed inside the Team section
        setActiveView('team-tasks');
        return null;
      /**
       * Both gated by the same rules the sidebar builds its menu from — see
       * canAccessClients / canAccessGstCompliance in utils/roles. Checked here
       * as well as there, so a typed view or a stale link cannot reach a section
       * the menu does not offer.
       */
      case 'clients':
        if (canAccessClients(user)) return <ClientManagement user={user} clientToOpen={clientToOpen} onClientOpened={() => setClientToOpen(null)} />;
        if (user) setActiveView(user.role);
        return null;
      case 'gst-compliance':
        if (canAccessGstCompliance(user)) return <GSTCompliance currentUser={user} onOpenClient={openClientMaster} />;
        if (user) setActiveView(user.role);
        return null;
      case 'income-tax':
        if (canAccessIncomeTax(user)) return <ITRRegister currentUser={user} onOpenClient={openClientMaster} />;
        if (user) setActiveView(user.role);
        return null;
      case 'accounting':
        if (user && (isApproverRole(user.role) || user.role === 'team-leader')) return <Accounting />;
        if (user) setActiveView(user.role);
        return null;
      case 'docs-manager':
        if (user && canAccessDocsManager(user)) {
          return <DocumentMovementManager user={user} />;
        }
        if (user) setActiveView(user.role);
        return null;
      case 'client-uploads':
        if (user && canAccessClientUploads(user)) return <ClientUploads user={user} />;
        if (user) setActiveView(user.role);
        return null;
      case 'document-vault':
        if (user && canAccessClientUploads(user)) return <DocumentVault />;
        if (user) setActiveView(user.role);
        return null;
      case 'approvals':
        if (user && isApproverRole(user.role)) return <ClientApprovalQueue />;
        if (user) setActiveView(user.role);
        return null;
      case 'salary':
      case 'leave':
        /** Parked sections remain dimmed in the sidebar and reject stale links. */
        if (user) setActiveView(user.role);
        return null;
      // case 'leave':
      //   return user
      //     ? <LeaveManagement userId={user.id} userName={user.name} userRole={user.role} />
      //     : null;
      case 'login-history':
        // Admin only. The per-user panel this replaces lived in Settings and
        // only ever showed you your own sign-ins, which audits nothing.
        if (user && user.role === 'admin') {
          return <LoginHistoryAdmin />;
        }
        if (user) {
          setActiveView(user.role);
        }
        return null;
      case 'calendar':
        // Only allow admin to access calendar management
        if (user && user.role === 'admin') {
          return <CalendarManagement user={user} />;
        }
        if (user) {
          setActiveView(user.role);
        }
        return null;
      case 'announcements':
        // Admins manage announcements; everyone else gets the read-only list of
        // the ones aimed at them.
        if (user && user.role === 'admin') {
          return <AnnouncementManagement user={user} />;
        }
        if (user) {
          return <AnnouncementsView user={user} />;
        }
        return null;
      // Partner level only. RevenueShare refuses anyone else on its own too —
      // a route is a menu decision, not a security boundary.
      case 'revenue-share':
        if (user && isApproverRole(user.role)) {
          return <RevenueShare user={user} />;
        }
        return null;

      case 'reports':
        // Only allow admin and partner to access reports
        if (user && isApproverRole(user.role)) {
          return <Reports user={user} />;
        }
        // Redirect other roles back to their dashboard
        if (user) {
          setActiveView(user.role);
        }
        return null;
      case 'inquiries':
        // Partner level sees the full Inquiry Management interface, others see My Inquiries
        if (isApproverRole(user?.role) && user?.role !== "admin") {
          return user ? <InquiryManagement userId={extractNumericId(user.id)} userName={user.name} /> : null;
        }
        return user ? <MyInquiries userId={extractNumericId(user.id)} userName={user.name} /> : null;
      case 'time-log':
      case 'attendance':
        // Temporarily hidden features - redirect to dashboard
        if (user) {
          setActiveView(user.role);
        }
        return null;
      default:
        return user ? renderDefaultDashboard() : null;
    }
  };

  const renderDefaultDashboard = () => {
    switch (user?.role) {
      case 'director':
      case 'partner':
        return <PartnerDashboard user={user || undefined} />;
      case 'admin':
        return <AdminDashboard user={user || undefined} />;
      case 'team-leader':
        return <TeamLeaderDashboard user={user || undefined} />;
      case 'team-member':
        return <TeamMemberDashboard user={user || undefined} />;
      case 'client':
        return <ClientDashboard />;
      default:
        return <PartnerDashboard user={user || undefined} />;
    }
  };

  if (!user) {
    if (showForgotPassword) {
      return <ForgotPassword onBack={() => setShowForgotPassword(false)} />;
    }
    return <Login notice={signInNotice} onLogin={handleLogin} onForgotPassword={() => setShowForgotPassword(true)} />;
  }

  return (
    // Keyed by user so switching accounts reloads every screen from scratch.
    <ToastProvider key={user.id}>
      <div className="flex h-screen flex-col overflow-hidden">
      {viewing && <ViewingAsBanner name={user.name} onReturn={returnToAdmin} />}
      <div className="flex min-h-0 flex-1 bg-background overflow-hidden">
        <Sidebar
          activeRole={activeView || user.role}
          onRoleChange={handleViewChange}
          user={user}
          onLogout={handleLogout}
          isMobileOpen={isMobileSidebarOpen}
          onMobileClose={() => setIsMobileSidebarOpen(false)}
        />
        <div className="flex-1 flex flex-col overflow-hidden w-full">
          <Navbar
            user={user}
            onLogout={handleLogout}
            onNavigate={handleViewChange}
            onMobileMenuToggle={() => setIsMobileSidebarOpen(!isMobileSidebarOpen)}
          />
          {/* Important Dates Bar - Shows for all users */}
          <ImportantDatesBar />
          <main className="flex-1 overflow-y-auto p-4 md:p-6">
            {/* One screen's crash stays one screen's crash: the shell around it
                survives, so the sidebar is still there to navigate away with —
                and switching view clears the error rather than needing a reload. */}
            <ErrorBoundary label="This screen" resetKey={activeView}>
              {renderDashboard()}
            </ErrorBoundary>
          </main>
        </div>
      </div>
      </div>
      {/* Urgent announcements cover every screen until acknowledged. Not while
          viewing: only the member can acknowledge their own. */}
      {!viewing && <UrgentAlertOverlay user={user} />}
    </ToastProvider>
  );
}
