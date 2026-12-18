/**
 * Target fields an Excel master file may be mapped onto.
 *
 * Every key is an `IMPORT_COLUMNS` key of the bulk importer, so a mapped
 * workbook is converted into the importer's canonical contract and validated
 * by exactly the same rules as a manual import. Fields that must never arrive
 * through a spreadsheet are deliberately absent:
 *   - `role`             HRMS access permissions are never granted by Excel;
 *   - Aadhaar numbers    only a verification STATUS is ever stored;
 *   - salary / loans     owned by Payroll; their history is transactional.
 */
import { IMPORT_COLUMNS } from '../employeeImportService.js';

export type FieldGroup = 'personal' | 'employment' | 'statutory' | 'additional';

export interface TargetField {
  key: string;
  label: string;
  group: FieldGroup;
  /** `id` = the unique matching key; `new` = required to create an employee. */
  required: 'id' | 'new' | false;
  sensitive: boolean;
  aliases: string[];
}

/** Compact form used for alias matching: lower-case letters and digits only. */
export function compactHeader(value: unknown): string {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const GROUP_OF: Record<string, FieldGroup> = {
  employee_id: 'employment', employee_code: 'employment', full_name: 'personal', first_name: 'personal',
  middle_name: 'personal', last_name: 'personal', father_name: 'personal', date_of_birth: 'personal',
  gender: 'personal', mobile_number: 'personal', alternate_mobile_number: 'personal', email: 'personal',
  permanent_address: 'personal', current_address: 'personal', pincode: 'personal', district: 'personal',
  city: 'personal', state: 'personal', emergency_contact_name: 'personal', emergency_contact_number: 'personal',
  pf_applicable: 'statutory', pf_number: 'statutory', uan_number: 'statutory', esi_applicable: 'statutory',
  esi_number: 'statutory', bank_name: 'statutory', bank_account_reference: 'statutory', ifsc_code: 'statutory',
  pan_number: 'statutory', payroll_employee_code: 'statutory', aadhaar_verification_status: 'statutory',
  employee_photo_reference: 'additional', employee_document_status: 'additional', remarks: 'additional',
  biometric_device_employee_id: 'additional', attendance_eligibility: 'additional',
};

const ALIASES: Record<string, string[]> = {
  employee_id: ['employeeid', 'empid', 'employeeno', 'empno', 'employeenumber', 'empcode', 'employeecode', 'staffid', 'staffno', 'idno', 'ecode', 'code', 'empidno', 'tokenno', 'cardno', 'employeeidno'],
  employee_code: ['legacycode', 'oldempcode', 'oldemployeecode', 'legacyemployeecode', 'previouscode'],
  full_name: ['name', 'employeename', 'empname', 'fullname', 'staffname', 'nameofemployee', 'nameoftheemployee', 'employeefullname'],
  first_name: ['firstname', 'fname', 'givenname'],
  middle_name: ['middlename', 'mname'],
  last_name: ['lastname', 'surname', 'lname', 'familyname'],
  father_name: ['fathername', 'fathersname', 'fatherhusbandname', 'fathershusbandsname', 'husbandname', 'guardianname', 'fhname', 'fatherorhusbandname', 'fatherhusband'],
  date_of_birth: ['dob', 'dateofbirth', 'birthdate', 'birthday'],
  gender: ['gender', 'sex'],
  mobile_number: ['mobile', 'mobileno', 'mobilenumber', 'phone', 'phoneno', 'phonenumber', 'contactno', 'contactnumber', 'cell', 'cellno', 'mob', 'mobno'],
  alternate_mobile_number: ['alternatemobile', 'altmobile', 'alternatephone', 'secondarymobile', 'alternatemobileno', 'alternatecontactno'],
  email: ['email', 'emailid', 'mailid', 'emailaddress', 'officialemail'],
  permanent_address: ['permanentaddress', 'permaddress', 'nativeaddress', 'homeaddress'],
  current_address: ['presentaddress', 'currentaddress', 'communicationaddress', 'address', 'residentialaddress', 'localaddress'],
  pincode: ['pincode', 'pin', 'postalcode', 'zip', 'zipcode'],
  district: ['district', 'dist'],
  city: ['city', 'town', 'place'],
  state: ['state'],
  company: ['company', 'companyname', 'organisation', 'organization', 'employer', 'firm', 'entity'],
  location_code: ['location', 'locationcode', 'locationname', 'branch', 'branchname', 'store', 'storename', 'unit', 'worklocation', 'site', 'showroom', 'storecode', 'branchcode'],
  department: ['department', 'dept', 'deptname', 'departmentname', 'deptcode'],
  team: ['team', 'teamname', 'group', 'workgroup'],
  section: ['section', 'subdepartment', 'counter', 'sectionname'],
  floor: ['floor', 'floorname', 'floorno'],
  designation: ['designation', 'desig', 'jobtitle', 'position', 'post', 'jobrole', 'role'],
  employment_type: ['employmenttype', 'emptype', 'employeetype', 'typeofemployment', 'natureofemployment'],
  employee_category: ['category', 'employeecategory', 'cadre', 'grade'],
  joining_date: ['doj', 'dateofjoining', 'joiningdate', 'joindate', 'datejoined', 'appointmentdate', 'dateofappointment'],
  confirmation_date: ['confirmationdate', 'dateofconfirmation', 'confirmedon'],
  reporting_manager_employee_id: ['reportingmanagerid', 'managerid', 'reportstoid', 'reportingto', 'reportingmanager', 'reportingmanageremployeeid'],
  employment_status: ['status', 'employeestatus', 'employmentstatus', 'workingstatus', 'activestatus', 'empstatus'],
  resignation_date: ['resignationdate', 'dateofresignation', 'dor', 'resignedon'],
  last_working_date: ['lastworkingdate', 'lwd', 'lastworkingday', 'relievingdate', 'dateofleaving', 'dol', 'exitdate', 'leavingdate', 'dateofexit'],
  pf_applicable: ['pfapplicable', 'pfeligible', 'pfyn', 'pfstatus'],
  pf_number: ['pfno', 'pfnumber', 'pfaccountno', 'epfno', 'pfaccountnumber', 'epfnumber'],
  uan_number: ['uan', 'uanno', 'uannumber'],
  esi_applicable: ['esiapplicable', 'esieligible', 'esiyn'],
  esi_number: ['esino', 'esinumber', 'esicno', 'esicnumber', 'ipnumber', 'ipno'],
  bank_name: ['bank', 'bankname'],
  bank_account_reference: ['accountno', 'bankaccount', 'acno', 'bankaccountno', 'accountnumber', 'bankacno', 'bankaccountnumber', 'salaryaccountno'],
  ifsc_code: ['ifsc', 'ifsccode', 'bankifsc'],
  pan_number: ['pan', 'panno', 'pannumber', 'pancard', 'pancardno'],
  payroll_employee_code: ['payrollcode', 'salarycode', 'payrollemployeecode', 'payrollid'],
  aadhaar_verification_status: ['aadhaarstatus', 'aadhaarverificationstatus', 'aadharstatus'],
  employee_photo_reference: ['photo', 'photofile', 'photograph', 'image', 'photopath', 'photoname', 'photofilename', 'picture'],
  biometric_device_employee_id: ['biometricid', 'deviceid', 'machineid', 'enrollno', 'enrollmentno', 'punchid', 'biometricno'],
  shift_id: ['shift', 'shiftcode'],
  employee_document_status: ['documentstatus', 'docstatus'],
  remarks: ['remarks', 'notes', 'comments', 'comment', 'remark'],
  emergency_contact_name: ['emergencycontactname', 'emergencycontact', 'nomineename'],
  emergency_contact_number: ['emergencycontactnumber', 'emergencycontactno', 'emergencyno', 'emergencynumber'],
  attendance_eligibility: ['attendanceeligible', 'attendanceeligibility'],
};

/** Header patterns we recognise but refuse to import, with the reason shown to HR. */
export const REFUSED_HEADERS: Array<{ test: (compact: string) => boolean; reason: string }> = [
  { test: (h) => /aadh?aa?r(no|number|card|cardno)?$/.test(h) && !/status/.test(h), reason: 'Aadhaar numbers are never stored; only an Aadhaar verification status may be imported.' },
  { test: (h) => /(salary|gross|basic|^ctc|wage|^hra$|netpay)/.test(h) && !/(code|account|acno|bank|slip)/.test(h), reason: 'Salary is managed in Payroll and is never overwritten from the master file.' },
  { test: (h) => /loan|advance|emi/.test(h), reason: 'Loan information is transactional and is managed in Payroll; it is not imported.' },
  { test: (h) => /^(hrmsrole|accessrole|loginrole|userrole|permission)/.test(h), reason: 'HRMS access roles are never granted from a spreadsheet.' },
  { test: (h) => /password|passwd|^otp$|^mpin$|^loginpin$/.test(h), reason: 'Credentials are never imported.' },
];

const EXCLUDED_KEYS = new Set(['role', 'biometric_enrollment_status', 'qr_pass_status', 'location_name', 'shift_name', 'floor']);

export const TARGET_FIELDS: TargetField[] = IMPORT_COLUMNS.filter((c) => !EXCLUDED_KEYS.has(c.key)).map((c) => ({
  key: c.key,
  label: c.label,
  group: GROUP_OF[c.key] || 'employment',
  required: c.key === 'employee_id' ? 'id' : c.presence === 'new' ? 'new' : false,
  sensitive: Boolean(c.sensitive) || ['pf_number', 'uan_number', 'esi_number', 'bank_name', 'ifsc_code', 'payroll_employee_code'].includes(c.key),
  aliases: ALIASES[c.key] || [compactHeader(c.key)],
}));

export const TARGET_KEYS = new Set(TARGET_FIELDS.map((f) => f.key));

export interface MappingSuggestion {
  header: string;
  column: number;
  target: string | null;
  confidence: number;
  refusedReason?: string;
}

/**
 * Suggest a target for every header. Exact alias matches win; a header that
 * merely contains an alias scores lower. Each target is used at most once.
 */
export function suggestMapping(headers: string[]): MappingSuggestion[] {
  const candidates: Array<{ column: number; target: string; confidence: number }> = [];
  const refused = new Map<number, string>();

  headers.forEach((raw, column) => {
    const h = compactHeader(raw);
    if (!h) return;
    for (const r of REFUSED_HEADERS) {
      if (r.test(h)) {
        refused.set(column, r.reason);
        return;
      }
    }
    for (const f of TARGET_FIELDS) {
      if (h === compactHeader(f.key) || f.aliases.includes(h)) {
        candidates.push({ column, target: f.key, confidence: f.key === 'designation' && h === 'role' ? 0.6 : 1 });
        continue;
      }
      const partial = f.aliases.find((a) => a.length >= 4 && (h.includes(a) || (h.length >= 5 && a.includes(h))));
      if (partial) candidates.push({ column, target: f.key, confidence: 0.7 });
    }
  });

  candidates.sort((a, b) => b.confidence - a.confidence || a.column - b.column);
  const usedTargets = new Set<string>();
  const byColumn = new Map<number, { target: string; confidence: number }>();
  for (const c of candidates) {
    if (usedTargets.has(c.target) || byColumn.has(c.column)) continue;
    usedTargets.add(c.target);
    byColumn.set(c.column, { target: c.target, confidence: c.confidence });
  }

  return headers.map((header, column) => ({
    header: String(header ?? ''),
    column,
    target: byColumn.get(column)?.target ?? null,
    confidence: byColumn.get(column)?.confidence ?? 0,
    refusedReason: refused.get(column),
  }));
}

/** How many cells in a row look like known headers — used to find the header row. */
export function headerScore(cells: string[]): number {
  let score = 0;
  for (const cell of cells) {
    const h = compactHeader(cell);
    if (!h || h.length > 40) continue;
    if (TARGET_FIELDS.some((f) => f.aliases.includes(h) || compactHeader(f.key) === h)) score++;
  }
  return score;
}
