/**
 * Left navigation model for the HRMS app shell.
 *
 * Every href here must point at a route that exists under `src/app`
 * (verified against the real page tree). Visibility is driven by two
 * complementary sources — never by the sidebar alone:
 *   1. `moduleKey` → the logged-in user's effective access map
 *      (`GET /access/me/permissions`, see `lib/rbac.ts`);
 *   2. `roles` → the same route groups `middleware.ts` enforces, so an entry
 *      is never rendered for a route that would bounce to /403.
 * The Express API re-checks `authorize()` on every request, so hiding an entry
 * is cosmetic convenience, not the actual permission gate.
 */
import {
  LayoutDashboard,
  Cpu,
  UserCheck,
  Users,
  Contact,
  UserMinus,
  Building2,
  ShieldCheck,
  Fingerprint,
  FolderLock,
  Calendar,
  Coffee,
  FileEdit,
  ClipboardCheck,
  Calculator,
  Banknote,
  Receipt,
  Wallet,
  BarChart3,
  CalendarClock,
  Coins,
  ScanFace,
  Store,
  Eye,
  FileText,
  ShieldAlert,
  Settings,
  Clock,
  MapPin,
  Database,
  HardDrive,
  Network,
  ClipboardList,
  UserCog,
  KeyRound,
  History,
  ListChecks,
  AlarmClock,
  PartyPopper,
  Briefcase,
  FileSpreadsheet,
  UploadCloud,
  RefreshCcw,
  Download,
  AlertTriangle,
  SlidersHorizontal,
  Table2,
  Cookie,
  UserPlus,
  Bell,
  Lock,
  Gauge,
  Server,
  Radio,
  Link2,
  ScrollText,
  Power,
  PackageCheck,
} from 'lucide-react';
import type { MyAccess } from '@/lib/rbac';
import { canAction, canEditModule, canViewModule } from '@/lib/rbac';
import {
  ADMIN_ROLES,
  HIRING_ROUTE_ROLES,
  OPERATIONS_ROUTE_ROLES,
  PAYROLL_ROUTE_ROLES,
  WORKFORCE_ROUTE_ROLES,
  EXCEL_ROUTE_ROLES,
  EXCEL_HR_ROLES,
  EXCEL_EXPORT_ROLES,
  EXCEL_ADMIN_ROLES,
  ESSL_VIEW_ROLES,
  ESSL_MAP_ROLES,
  roleInGroup,
} from '@/lib/roles';

const ADMIN = [...ADMIN_ROLES];
const WORKFORCE = [...WORKFORCE_ROUTE_ROLES];
const PAYROLL = [...PAYROLL_ROUTE_ROLES];
const OPERATIONS = [...OPERATIONS_ROUTE_ROLES];
const EXCEL_ALL = [...EXCEL_ROUTE_ROLES];
const EXCEL_HR = [...EXCEL_HR_ROLES];
const EXCEL_EXPORT = [...EXCEL_EXPORT_ROLES];
const EXCEL_ADMIN = [...EXCEL_ADMIN_ROLES];
const HIRING = [...HIRING_ROUTE_ROLES];
const ESSL_VIEW = [...ESSL_VIEW_ROLES];
const ESSL_MAP = [...ESSL_MAP_ROLES];

export interface NavItem {
  title: string;
  href: string;
  icon: any;
  badge?: string;
  /** RBAC module key from the backend access map. */
  moduleKey?: string;
  /** Route roles, kept identical to `middleware.ts` rules. */
  roles?: readonly string[];
  /** When true the entry needs `edit` access on the module, not just view. */
  requiresEdit?: boolean;
  /** When true the entry needs the module's `export` action. */
  requiresExport?: boolean;
}

export interface NavSectionTheme {
  color: string;
  dotColor: string;
  activeGradient: string;
  hoverColor: string;
  iconColor: string;
}

export interface NavSectionConfig {
  title: string;
  theme: NavSectionTheme;
  items: NavItem[];
}

const theme = (
  color: string,
  dotColor: string,
  activeGradient: string,
  hoverColor: string,
  iconColor: string
): NavSectionTheme => ({ color, dotColor, activeGradient, hoverColor, iconColor });

export const enterpriseNavigation: NavSectionConfig[] = [
  {
    title: 'Core Workspace',
    theme: theme(
      'text-sky-200',
      'bg-sky-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-sky-300',
      'hover:text-white hover:bg-white/10',
      'text-sky-300 group-hover:text-white'
    ),
    items: [
      { title: 'Dashboard', href: '/dashboard', icon: LayoutDashboard, moduleKey: 'DASHBOARD' },
      { title: 'My Desk Self-Service', href: '/my-desk', icon: UserCheck },
    ],
  },
  {
    title: 'Employee Management',
    theme: theme(
      'text-emerald-200',
      'bg-emerald-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-emerald-300',
      'hover:text-white hover:bg-white/10',
      'text-emerald-300 group-hover:text-white'
    ),
    items: [
      { title: 'Employee Directory', href: '/employees', icon: Users, moduleKey: 'USERS', roles: WORKFORCE },
      { title: 'Create Employee', href: '/employees/create', icon: UserPlus, moduleKey: 'USERS', roles: WORKFORCE, badge: 'New' },
      { title: 'Employee Login Credentials', href: '/employees/credentials', icon: KeyRound, moduleKey: 'USERS', roles: WORKFORCE },
      { title: 'Employee Profile', href: '/employees/profile', icon: Contact, moduleKey: 'MY_PROFILE' },
      { title: 'Employee Documents', href: '/employees/documents', icon: FolderLock, badge: 'Dossier', moduleKey: 'DOCUMENT_MANAGEMENT', roles: WORKFORCE },
      { title: 'Employee Attendance', href: '/employees/attendance', icon: ClipboardCheck, moduleKey: 'ATTENDANCE', roles: WORKFORCE },
      { title: 'Face Recognition Registration', href: '/employees/face-registration', icon: ScanFace, moduleKey: 'USERS', roles: WORKFORCE, badge: 'Biometric' },
      { title: 'Salary Details', href: '/employees/salary', icon: Wallet, moduleKey: 'SALARY_CADRES', roles: [...WORKFORCE, ...PAYROLL] },
      { title: 'Salary Slips', href: '/employees/salary-slips', icon: Receipt, moduleKey: 'SALARY_CADRES', roles: [...WORKFORCE, ...PAYROLL] },
      { title: 'Leave Details', href: '/employees/leaves', icon: CalendarClock, moduleKey: 'LEAVE_APPROVAL', roles: WORKFORCE },
      { title: 'Reset Employee Credentials', href: '/employees/reset-credentials', icon: Lock, moduleKey: 'USERS', roles: WORKFORCE },
      { title: 'Account Activation / Deactivation', href: '/employees/activation', icon: UserMinus, moduleKey: 'USERS', roles: WORKFORCE },
      { title: 'Full & Final Settlement', href: '/employees/former', icon: Banknote, badge: 'Settlement', roles: [...WORKFORCE, ...PAYROLL] },
    ],
  },
  {
    title: 'Excel Management',
    theme: theme(
      'text-lime-200',
      'bg-lime-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-lime-300',
      'hover:text-white hover:bg-white/10',
      'text-lime-300 group-hover:text-white'
    ),
    items: [
      { title: 'Excel Dashboard', href: '/excel-management', icon: FileSpreadsheet, roles: EXCEL_HR },
      { title: 'Upload Excel', href: '/excel-management/upload', icon: UploadCloud, roles: EXCEL_HR },
      { title: 'Employee Master Data', href: '/excel-management/employees', icon: Table2, roles: EXCEL_ALL },
      { title: 'Automatic Synchronisation', href: '/excel-management/sync', icon: RefreshCcw, roles: EXCEL_HR, badge: 'Live' },
      { title: 'Import History', href: '/excel-management/history', icon: History, roles: EXCEL_HR },
      { title: 'Export Employee Data', href: '/excel-management/export', icon: Download, roles: EXCEL_EXPORT },
      { title: 'Error Management', href: '/excel-management/errors', icon: AlertTriangle, roles: EXCEL_HR },
      { title: 'Synchronisation Settings', href: '/excel-management/settings', icon: SlidersHorizontal, roles: EXCEL_ADMIN },
      { title: 'Audit History', href: '/excel-management/audit', icon: ListChecks, roles: EXCEL_HR },
    ],
  },
  {
    title: 'Attendance Management',
    theme: theme(
      'text-amber-200',
      'bg-amber-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-amber-300',
      'hover:text-white hover:bg-white/10',
      'text-amber-300 group-hover:text-white'
    ),
    items: [
      { title: 'Attendance Register', href: '/attendance/register', icon: ClipboardCheck, moduleKey: 'MY_ATTENDANCE' },
      {
        title: 'Missed Punching Details',
        href: '/attendance/missed-punching',
        icon: Clock,
        badge: 'Attention',
        roles: WORKFORCE,
      },
      { title: 'Biometric Punches Ledger', href: '/attendance/punches', icon: Fingerprint, moduleKey: 'ATTENDANCE' },
      {
        title: 'Attendance Excel Download',
        href: '/attendance/export',
        icon: FileSpreadsheet,
        moduleKey: 'ATTENDANCE',
        requiresExport: true,
        roles: WORKFORCE,
      },
      { title: 'Floor Shifts & Rosters', href: '/attendance/shifts', icon: Calendar, moduleKey: 'SHIFT_SCHEDULING' },
      { title: 'Lunch & Break Tracker', href: '/attendance/breaks', icon: Coffee, moduleKey: 'MY_ATTENDANCE' },
      {
        title: 'Punch Corrections',
        href: '/attendance/corrections',
        icon: FileEdit,
        moduleKey: 'ATTENDANCE_CORRECTIONS',
        roles: WORKFORCE,
      },
      {
        title: 'Attendance Calculation',
        href: '/attendance/calculation',
        icon: Calculator,
        roles: WORKFORCE,
      },
      {
        title: 'Late & Fine Management',
        href: '/attendance/late-fines',
        icon: AlarmClock,
        badge: 'Policy',
        moduleKey: 'LATE_FINES',
        roles: WORKFORCE,
      },
      {
        title: 'Biometric Device Manager',
        href: '/attendance/devices',
        icon: Cpu,
        badge: 'eSSL IoT',
        roles: WORKFORCE,
      },
      {
        title: 'Office Attendance Kiosk',
        href: '/attendance/kiosk',
        icon: ScanFace,
        badge: 'Kiosk Mode',
        roles: WORKFORCE,
      },
    ],
  },
  {
    title: 'eSSL Biometric Integration',
    theme: theme(
      'text-sky-200',
      'bg-sky-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-sky-300',
      'hover:text-white hover:bg-white/10',
      'text-sky-300 group-hover:text-white'
    ),
    items: [
      { title: 'Device Dashboard', href: '/essl-integration', icon: Gauge, roles: ESSL_VIEW },
      { title: 'Device Configuration', href: '/essl-integration/configuration', icon: Server, roles: ESSL_VIEW },
      { title: 'Live Attendance', href: '/essl-integration/live-attendance', icon: Radio, roles: ESSL_VIEW, badge: 'Live' },
      { title: 'Employee Mapping', href: '/essl-integration/employee-mapping', icon: Link2, roles: ESSL_MAP },
      { title: 'Synchronization Logs', href: '/essl-integration/sync-logs', icon: ScrollText, roles: ESSL_VIEW },
      { title: 'Service Management', href: '/essl-integration/service', icon: Power, roles: ESSL_VIEW },
      { title: 'Device Installer', href: '/essl-integration/installer', icon: PackageCheck, roles: ESSL_VIEW },
      {
        title: 'ESSL Biometric & SQL Hub',
        href: '/attendance/essl-biometric',
        icon: Database,
        badge: 'SQL Sync',
        moduleKey: 'ATTENDANCE',
      },
    ],
  },
  {
    title: 'Organization & Locations',
    theme: theme(
      'text-violet-200',
      'bg-violet-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-violet-300',
      'hover:text-white hover:bg-white/10',
      'text-violet-300 group-hover:text-white'
    ),
    items: [
      {
        title: 'Store / Location Management',
        href: '/organization/locations',
        icon: MapPin,
        badge: 'Hubs',
        moduleKey: 'STORES',
        roles: WORKFORCE,
      },
      { title: 'Departments & Units', href: '/organization/departments', icon: Building2, roles: WORKFORCE },
      { title: 'Designations', href: '/organization/designations', icon: UserCog, roles: WORKFORCE },
      { title: 'Floor Managers', href: '/organization/floor-managers', icon: Network, roles: WORKFORCE },
      { title: 'Holidays & Weekly Offs', href: '/organization/holidays', icon: PartyPopper, roles: WORKFORCE },
      {
        title: 'Approval Queue',
        href: '/organization/approvals',
        icon: ClipboardList,
        badge: 'Workflow',
        roles: WORKFORCE,
      },
    ],
  },
  {
    title: 'Talent Acquisition',
    theme: theme(
      'text-teal-200',
      'bg-teal-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-teal-300',
      'hover:text-white hover:bg-white/10',
      'text-teal-300 group-hover:text-white'
    ),
    items: [
      { title: 'Hiring Dashboard', href: '/hiring', icon: Briefcase, moduleKey: 'RECRUITMENT', roles: HIRING },
      { title: 'Job Openings & Forms', href: '/hiring/forms', icon: ClipboardList, moduleKey: 'RECRUITMENT', roles: HIRING },
      { title: 'Candidate Pipeline', href: '/hiring/candidates', icon: Users, moduleKey: 'RECRUITMENT', roles: HIRING },
      { title: 'Hiring Settings', href: '/hiring/settings', icon: Settings, moduleKey: 'RECRUITMENT', roles: HIRING },
    ],
  },
  {
    title: 'Payroll & Settlements',
    theme: theme(
      'text-rose-200',
      'bg-rose-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-rose-300',
      'hover:text-white hover:bg-white/10',
      'text-rose-300 group-hover:text-white'
    ),
    items: [
      {
        title: 'Payroll & Payslips',
        href: '/payroll/payslips',
        icon: Receipt,
        moduleKey: 'SALARY_CADRES',
        roles: PAYROLL,
      },
      { title: 'Payroll Dashboard', href: '/payroll', icon: Banknote, roles: PAYROLL },
      {
        title: 'Salary Structure',
        href: '/payroll/salary-structure',
        icon: Wallet,
        moduleKey: 'SALARY_CADRES',
        requiresEdit: true,
        roles: PAYROLL,
      },
      { title: 'Payroll Reports', href: '/payroll/reports', icon: BarChart3, roles: PAYROLL },
      { title: 'Floor Salary Overview', href: '/payroll/floor-overview', icon: Store, roles: PAYROLL },
      { title: 'Leave Approvals', href: '/leaves', icon: CalendarClock, moduleKey: 'LEAVE_APPROVAL' },
      { title: 'Incentive Calculation', href: '/incentives/calculation', icon: Coins, roles: PAYROLL },
    ],
  },
  {
    title: 'Field Operations & KYC',
    theme: theme(
      'text-cyan-200',
      'bg-cyan-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-cyan-300',
      'hover:text-white hover:bg-white/10',
      'text-cyan-300 group-hover:text-white'
    ),
    items: [
      { title: 'KYC Verification', href: '/operations/kyc', icon: ShieldCheck, badge: 'DigiLocker', roles: OPERATIONS },
      { title: 'Face Verification', href: '/operations/face-verification', icon: ScanFace, roles: OPERATIONS },
      { title: 'Selling Points & Counters', href: '/operations/selling-points', icon: Store, roles: OPERATIONS },
      { title: 'Observation Module', href: '/operations/observations', icon: Eye, roles: OPERATIONS },
      { title: 'Live Attendance Floor', href: '/operations/live-attendance', icon: LayoutDashboard, roles: OPERATIONS },
      { title: 'Live Streams', href: '/operations/live-streams', icon: Eye, roles: OPERATIONS },
      { title: 'Break Policy Ops', href: '/operations/breaks', icon: Coffee, roles: OPERATIONS },
      { title: 'Time Shifts Board', href: '/operations/time-shifts', icon: Clock, roles: OPERATIONS },
    ],
  },
  {
    title: 'Reports & Administration',
    theme: theme(
      'text-indigo-200',
      'bg-indigo-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-indigo-300',
      'hover:text-white hover:bg-white/10',
      'text-indigo-300 group-hover:text-white'
    ),
    items: [
      { title: 'Governance Reports', href: '/reports', icon: FileText, roles: WORKFORCE },
      {
        title: 'Access Overview',
        href: '/admin/access',
        icon: ShieldCheck,
        badge: 'RBAC',
        moduleKey: 'ROLES_PERMISSIONS',
        roles: ADMIN,
      },
      {
        title: 'Role Management',
        href: '/admin/roles',
        icon: KeyRound,
        moduleKey: 'ROLES_PERMISSIONS',
        roles: ADMIN,
      },
      {
        title: 'Module Access',
        href: '/admin/module-access',
        icon: Network,
        moduleKey: 'MODULE_ACCESS',
        roles: ADMIN,
      },
      { title: 'Users & Assignments', href: '/admin/users', icon: UserCog, roles: ADMIN },
      {
        title: 'Audit Logs & Security',
        href: '/admin/audit-logs',
        icon: ShieldAlert,
        moduleKey: 'AUDIT_LOGS',
        roles: ADMIN,
      },
      {
        title: 'User Credentials',
        href: '/admin/credentials',
        icon: KeyRound,
        badge: 'Admin',
        moduleKey: 'USER_CREDENTIALS',
        roles: ADMIN,
      },
      {
        title: 'Security Operations',
        href: '/admin/security',
        icon: ShieldAlert,
        moduleKey: 'SECURITY_MONITORING',
        roles: ADMIN,
      },
      { title: 'System Settings', href: '/admin/settings', icon: Settings, roles: ADMIN },
      { title: 'Registration Approvals', href: '/admin/registrations', icon: ClipboardCheck, roles: ADMIN },
      { title: 'Database & Shards', href: '/admin/shards', icon: Database, badge: 'MySQL', roles: ADMIN },
      { title: 'Local DB & Backups', href: '/admin/local-database', icon: HardDrive, roles: ADMIN },
    ],
  },
  {
    title: 'Compliance & Legal',
    theme: theme(
      'text-teal-200',
      'bg-teal-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-teal-300',
      'hover:text-white hover:bg-white/10',
      'text-teal-300 group-hover:text-white'
    ),
    items: [
      { title: 'Privacy Policy', href: '/privacy-policy', icon: ShieldCheck },
      { title: 'Terms of Use', href: '/terms-of-use', icon: FileText },
      { title: 'Cookie Policy', href: '/cookie-policy', icon: Cookie },
      { title: 'Data Retention', href: '/data-retention', icon: Database },
    ],
  },
];

/**
 * Sidebar filtering: role group first (mirrors middleware), then the effective
 * RBAC module access map when the user is governed by it.
 */
export function isNavItemAllowed(
  item: NavItem,
  role: string,
  access: MyAccess | null
): boolean {
  if (item.roles && !roleInGroup(role, item.roles)) return false;

  if (item.moduleKey && access && !access.loading && access.source === 'rbac') {
    if (item.requiresExport) return canAction(access, item.moduleKey, 'export');
    return item.requiresEdit
      ? canEditModule(access, item.moduleKey)
      : canViewModule(access, item.moduleKey);
  }

  return true;
}

export const employeeNavigation: NavSectionConfig[] = [
  {
    title: 'Employee Portal',
    theme: theme(
      'text-emerald-200',
      'bg-emerald-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-emerald-300',
      'hover:text-white hover:bg-white/10',
      'text-emerald-300 group-hover:text-white'
    ),
    items: [
      { title: 'My Attendance', href: '/my-desk?tab=attendance', icon: ClipboardCheck },
      { title: 'Mark Attendance', href: '/my-desk?action=mark-attendance', icon: ScanFace, badge: 'Face Auth' },
      { title: 'My Leave', href: '/my-desk?tab=leave', icon: CalendarClock },
      { title: 'My Salary', href: '/my-desk?tab=salary', icon: Wallet },
      { title: 'Download Salary Slip (PDF)', href: '/my-desk?tab=payslip', icon: Receipt },
      { title: 'My Profile', href: '/employees/profile', icon: Contact },
      { title: 'Attendance Correction Request', href: '/my-desk?tab=correction', icon: FileEdit },
      { title: 'My Notifications', href: '/my-desk?tab=notifications', icon: Bell },
    ],
  },
  {
    title: 'Compliance & Legal',
    theme: theme(
      'text-teal-200',
      'bg-teal-400',
      'bg-[#092b69] text-white shadow-md border-l-[3.5px] border-teal-300',
      'hover:text-white hover:bg-white/10',
      'text-teal-300 group-hover:text-white'
    ),
    items: [
      { title: 'Privacy Policy', href: '/privacy-policy', icon: ShieldCheck },
      { title: 'Terms of Use', href: '/terms-of-use', icon: FileText },
      { title: 'Cookie Policy', href: '/cookie-policy', icon: Cookie },
      { title: 'Data Retention', href: '/data-retention', icon: Database },
    ],
  },
];

export function buildVisibleNavigation(
  role: string,
  access: MyAccess | null
): NavSectionConfig[] {
  // If the signed-in user is a non-management employee, present the restricted Employee Dashboard navigation
  const isManagement = roleInGroup(role, WORKFORCE_ROUTE_ROLES) || roleInGroup(role, ADMIN_ROLES);
  if (!isManagement) {
    return employeeNavigation;
  }

  return enterpriseNavigation
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => isNavItemAllowed(item, role, access)),
    }))
    .filter((section) => section.items.length > 0);
}

/**
 * Longest-prefix winner is the active entry, so `/employees/inactive` highlights
 * "Inactive Employees" rather than "Employee Details", and a nested/dynamic
 * route such as `/employees/profile/emp_bsc_1604` highlights the deepest
 * matching entry.
 */
export function computeActiveHref(pathname: string | null | undefined, sections: NavSectionConfig[]): string | null {
  const safePath = pathname || '';
  let best: string | null = null;
  let bestLen = -1;

  for (const section of sections) {
    for (const item of section.items) {
      const itemPath = item.href.split('?')[0];
      const matches = safePath === itemPath || safePath.startsWith(`${itemPath}/`);
      if (matches && itemPath.length > bestLen) {
        bestLen = itemPath.length;
        best = item.href;
      }
    }
  }

  return best;
}

/** Kept for backwards compatibility with any page importing the old helper. */
export function isNavItemActive(pathname: string | null | undefined, itemHref: string): boolean {
  const safePath = pathname || '';
  const itemPath = itemHref.split('?')[0];
  return safePath === itemPath || safePath.startsWith(`${itemPath}/`);
}
