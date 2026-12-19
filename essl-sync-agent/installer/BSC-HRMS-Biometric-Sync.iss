; BSC HRMS Biometric Sync — Windows installer (Inno Setup 6)
;
; Build: node scripts/build.mjs --installer   (passes AppVersion and SourceDir)
;
; The wizard collects the HRMS address + one-time enrollment code, the SQL
; Server connection and the sync settings, validates each page against the
; real servers (the bundled executable runs from the installer's private temp
; directory), enrols the service with the HRMS and stores the credentials
; with Windows DPAPI. It then installs and starts the Windows service.
; Nothing secret is compiled into this installer or the executable.

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\app"
#endif
#define AppName "BSC HRMS Biometric Sync"
#define ServiceId "BSCHRMSBiometricSync"
#define ExeName "bsc-essl-sync.exe"

[Setup]
AppId={{8E3C5D2A-6B1F-4C7E-9A4D-2F5B7C1E9D30}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=BSC Textiles
AppComments=Synchronises eSSL biometric attendance from Microsoft SQL Server to the BSC HRMS
DefaultDirName={autopf}\BSC HRMS\Biometric Sync
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputBaseFilename={#AppName} Setup {#AppVersion}
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
MinVersion=10.0.17763
WizardStyle=modern
WizardSizePercent=110
SetupLogging=yes
CloseApplications=no
RestartApplications=no
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#ExeName}
VersionInfoVersion={#AppVersion}
VersionInfoCompany=BSC Textiles
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} Setup
InfoBeforeFile=requirements.txt

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#SourceDir}\{#ExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\{#ServiceId}.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\{#ServiceId}.xml"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\THIRD-PARTY-NOTICES.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\INSTALLATION_GUIDE.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "tools\*.cmd"; DestDir: "{app}\tools"; Flags: ignoreversion

[Icons]
Name: "{group}\Configure Biometric Sync"; Filename: "{app}\tools\Configure.cmd"; WorkingDir: "{app}"
Name: "{group}\Test Connections"; Filename: "{app}\tools\Test Connections.cmd"; WorkingDir: "{app}"
Name: "{group}\Service Status"; Filename: "{app}\tools\Service Status.cmd"; WorkingDir: "{app}"
Name: "{group}\Start Service"; Filename: "{app}\tools\Start Service.cmd"; WorkingDir: "{app}"
Name: "{group}\Stop Service"; Filename: "{app}\tools\Stop Service.cmd"; WorkingDir: "{app}"
Name: "{group}\Restart Service"; Filename: "{app}\tools\Restart Service.cmd"; WorkingDir: "{app}"
Name: "{group}\Collect Diagnostics"; Filename: "{app}\tools\Collect Diagnostics.cmd"; WorkingDir: "{app}"
Name: "{group}\Open Logs"; Filename: "{app}\tools\Open Logs.cmd"; WorkingDir: "{app}"
Name: "{group}\Installation Guide"; Filename: "{app}\INSTALLATION_GUIDE.md"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"

[UninstallRun]
Filename: "{app}\{#ServiceId}.exe"; Parameters: "stop"; Flags: runhidden waituntilterminated; RunOnceId: "StopService"
Filename: "{app}\{#ServiceId}.exe"; Parameters: "uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveService"

[Code]
const
  DataSubDir = 'BSC HRMS\Biometric Sync';

var
  ModePage: TInputOptionWizardPage;
  HrmsPage: TInputQueryWizardPage;
  SqlPage: TInputQueryWizardPage;
  SqlOptPage: TInputOptionWizardPage;
  AuthPage: TInputOptionWizardPage;
  CredPage: TInputQueryWizardPage;
  LocPage: TInputOptionWizardPage;
  SyncPage: TInputQueryWizardPage;
  Progress: TOutputProgressWizardPage;
  ToolExtracted: Boolean;
  ConfigApplied: Boolean;
  ApiChecked: String;

function DataDir(): String;
begin
  Result := ExpandConstant('{commonappdata}\') + DataSubDir;
end;

function ExistingConfig(): Boolean;
begin
  Result := FileExists(DataDir() + '\config.json') and FileExists(DataDir() + '\secrets.bin');
end;

function KeepingConfig(): Boolean;
begin
  Result := ExistingConfig() and (ModePage <> nil) and ModePage.Values[0];
end;

function JsonEscape(const S: String): String;
var
  I: Integer;
  C: Char;
begin
  Result := '';
  for I := 1 to Length(S) do
  begin
    C := S[I];
    if C = '\' then Result := Result + '\\'
    else if C = '"' then Result := Result + '\"'
    else if Ord(C) < 32 then Result := Result + Format('\u%.4x', [Ord(C)])
    else Result := Result + C;
  end;
end;

function JStr(const Key, Value: String): String;
begin
  Result := '"' + Key + '": "' + JsonEscape(Value) + '"';
end;

function JBool(const Key: String; Value: Boolean): String;
begin
  if Value then Result := '"' + Key + '": true' else Result := '"' + Key + '": false';
end;

function LocationCode(): String;
begin
  if LocPage.Values[0] then Result := 'BEL'
  else if LocPage.Values[1] then Result := 'DAV'
  else Result := 'SHI';
end;

function BuildInput(): String;
var
  AuthMode: String;
begin
  if AuthPage.Values[1] then AuthMode := 'windows' else AuthMode := 'sql';
  Result := '{' +
    JStr('apiBaseUrl', Trim(HrmsPage.Values[0])) + ', ' +
    JStr('enrollmentCode', Trim(HrmsPage.Values[1])) + ', ' +
    JStr('sqlHost', Trim(SqlPage.Values[0])) + ', ' +
    JStr('sqlInstance', Trim(SqlPage.Values[1])) + ', ' +
    JStr('sqlPort', Trim(SqlPage.Values[2])) + ', ' +
    JStr('sqlDatabase', Trim(SqlPage.Values[3])) + ', ' +
    JBool('sqlEncrypt', SqlOptPage.Values[0]) + ', ' +
    JBool('sqlTrustCert', SqlOptPage.Values[1]) + ', ' +
    JStr('sqlAuthMode', AuthMode) + ', ' +
    JStr('sqlUsername', Trim(CredPage.Values[0])) + ', ' +
    JStr('sqlPassword', CredPage.Values[1]) + ', ' +
    JStr('sqlDomain', Trim(CredPage.Values[2])) + ', ' +
    JStr('locationCode', LocationCode()) + ', ' +
    JStr('intervalSeconds', Trim(SyncPage.Values[0])) + ', ' +
    JStr('historyDays', Trim(SyncPage.Values[1])) +
    '}';
end;

function ToolPath(): String;
begin
  if not ToolExtracted then
  begin
    ExtractTemporaryFile('{#ExeName}');
    ToolExtracted := True;
  end;
  Result := ExpandConstant('{tmp}\{#ExeName}');
end;

{ Runs "bsc-essl-sync.exe <Command>" with the wizard values; returns True on success
  and the message (first line OK/FAIL stripped) in Msg. The input file holds the
  password, so it is deleted as soon as the tool has read it. }
function RunTool(const Command, Caption: String; var Msg: String): Boolean;
var
  InFile, OutFile: String;
  Lines: TArrayOfString;
  Code, I: Integer;
  Data: AnsiString;
begin
  Result := False;
  InFile := ExpandConstant('{tmp}\wizard-input.json');
  OutFile := ExpandConstant('{tmp}\wizard-result.txt');
  DeleteFile(OutFile);
  SetArrayLength(Lines, 1);
  Lines[0] := BuildInput();
  if not SaveStringsToUTF8File(InFile, Lines, False) then
  begin
    Msg := 'Could not write a temporary file.';
    Exit;
  end;
  Progress.SetText(Caption, 'This can take up to 30 seconds.');
  Progress.SetProgress(0, 0);
  Progress.Show;
  try
    if not Exec(ToolPath(), Command + ' --input "' + InFile + '" --result-text "' + OutFile + '"', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) then
    begin
      Msg := 'Could not run the configuration tool: ' + SysErrorMessage(Code);
      Exit;
    end;
  finally
    DeleteFile(InFile);
    Progress.Hide;
  end;
  if not LoadStringFromFile(OutFile, Data) then
  begin
    Msg := 'The configuration tool did not report a result (exit code ' + IntToStr(Code) + ').';
    Exit;
  end;
  DeleteFile(OutFile);
  Msg := String(Data);
  I := Pos(#13#10, Msg);
  if I > 0 then
  begin
    Result := Copy(Msg, 1, I - 1) = 'OK';
    Msg := Copy(Msg, I + 2, Length(Msg));
  end
  else
    Result := Msg = 'OK';
end;

procedure InitializeWizard();
begin
  ModePage := CreateInputOptionPage(wpSelectDir,
    'Existing configuration found',
    'This computer already has a BSC HRMS Biometric Sync configuration.',
    'Keep it to upgrade the program only. Choose Reconfigure to enter new connection details; this needs a new enrollment code (HRMS > Service Management > New enrollment code).',
    True, False);
  ModePage.Add('Keep the current configuration (recommended for upgrades)');
  ModePage.Add('Reconfigure');
  ModePage.Values[0] := True;

  HrmsPage := CreateInputQueryPage(ModePage.ID,
    'HRMS connection',
    'Where should attendance be sent?',
    'Enter the HRMS website address and the one-time enrollment code from HRMS > eSSL Biometric Integration > Service Management > Register sync service.');
  HrmsPage.Add('HRMS address (https://...):', False);
  HrmsPage.Add('Enrollment code (XXXX-XXXX-XXXX-XXXX):', False);
  HrmsPage.Values[0] := 'https://hrms.bsctextiles.in';

  SqlPage := CreateInputQueryPage(HrmsPage.ID,
    'Microsoft SQL Server',
    'Which SQL Server holds the eSSL attendance database?',
    'Use the computer where eSSL eTimeTrackLite stores its data. For a named instance enter it separately (for example SQLEXPRESS); enter a TCP port only if the instance uses a fixed port or SQL Server Browser is not running.');
  SqlPage.Add('Server host name or IP address:', False);
  SqlPage.Add('Instance name (optional):', False);
  SqlPage.Add('TCP port (optional):', False);
  SqlPage.Add('Database name:', False);
  SqlPage.Values[3] := 'etimetracklite1';

  SqlOptPage := CreateInputOptionPage(SqlPage.ID,
    'SQL Server connection security',
    'How should the connection to SQL Server be protected?',
    'Encrypt the connection when SQL Server has a certificate. "Trust server certificate" accepts the self-signed certificate SQL Server creates by default; clear it if a trusted certificate is installed.',
    False, False);
  SqlOptPage.Add('Encrypt the connection (TLS)');
  SqlOptPage.Add('Trust the server certificate');
  SqlOptPage.Values[0] := False;
  SqlOptPage.Values[1] := True;

  AuthPage := CreateInputOptionPage(SqlOptPage.ID,
    'SQL Server authentication',
    'How does this service sign in to SQL Server?',
    'A dedicated login with read-only access (db_datareader) to the eSSL database is recommended.',
    True, False);
  AuthPage.Add('SQL Server authentication (login and password)');
  AuthPage.Add('Windows authentication with a Windows account (NTLM)');
  AuthPage.Values[0] := True;

  CredPage := CreateInputQueryPage(AuthPage.ID,
    'SQL Server credentials',
    'Enter the account the service uses to read attendance.',
    'The password is encrypted with Windows DPAPI and stored where only administrators and the service can read it. For Windows authentication, also enter the domain (or the SQL Server computer name for a local Windows account).');
  CredPage.Add('User name:', False);
  CredPage.Add('Password:', True);
  CredPage.Add('Windows domain (Windows authentication only):', False);

  LocPage := CreateInputOptionPage(CredPage.ID,
    'Location',
    'Which BSC location do these terminals belong to?',
    'This must match the location the sync service was registered for in the HRMS.',
    True, False);
  LocPage.Add('BEL - Belagavi');
  LocPage.Add('DAV - Davanagere');
  LocPage.Add('SHI - Shivamogga');
  LocPage.Values[1] := True;

  SyncPage := CreateInputQueryPage(LocPage.ID,
    'Synchronisation',
    'How often should new attendance be read, and how much history should be loaded?',
    'New punches are read every few seconds (5-300). On the first run the service also loads past attendance for the number of days below; records already in the HRMS are skipped as duplicates.');
  SyncPage.Add('Synchronisation interval in seconds (5-300):', False);
  SyncPage.Add('Initial history to load, in days (0-730):', False);
  SyncPage.Values[0] := '10';
  SyncPage.Values[1] := '31';

  Progress := CreateOutputProgressPage('Please wait', 'Checking the connection...');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID = ModePage.ID then Result := not ExistingConfig()
  else if (PageID = HrmsPage.ID) or (PageID = SqlPage.ID) or (PageID = SqlOptPage.ID) or (PageID = AuthPage.ID) or
          (PageID = CredPage.ID) or (PageID = LocPage.ID) or (PageID = SyncPage.ID) then
    Result := KeepingConfig() or ConfigApplied;
end;

function IsDigits(const S: String): Boolean;
var
  I: Integer;
begin
  Result := Length(S) > 0;
  for I := 1 to Length(S) do
    if (S[I] < '0') or (S[I] > '9') then Result := False;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Msg: String;
  N: Integer;
begin
  Result := True;

  if CurPageID = HrmsPage.ID then
  begin
    if Pos('https://', Lowercase(Trim(HrmsPage.Values[0]))) <> 1 then
    begin
      MsgBox('The HRMS address must start with https://', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if Length(Trim(HrmsPage.Values[1])) < 16 then
    begin
      MsgBox('Enter the 16-character enrollment code shown in the HRMS when the sync service was registered.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if ApiChecked <> Trim(HrmsPage.Values[0]) then
    begin
      if not RunTool('test-api', 'Contacting the HRMS...', Msg) then
      begin
        MsgBox('The HRMS could not be reached:' + #13#10#13#10 + Msg, mbError, MB_OK);
        Result := False;
        Exit;
      end;
      ApiChecked := Trim(HrmsPage.Values[0]);
    end;
  end;

  if CurPageID = SqlPage.ID then
  begin
    if (Trim(SqlPage.Values[0]) = '') or (Trim(SqlPage.Values[3]) = '') then
    begin
      MsgBox('Enter the SQL Server host and the database name.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if (Trim(SqlPage.Values[2]) <> '') and not IsDigits(Trim(SqlPage.Values[2])) then
    begin
      MsgBox('The TCP port must be a number (or leave it empty).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
  end;

  if CurPageID = CredPage.ID then
  begin
    if (Trim(CredPage.Values[0]) = '') or (CredPage.Values[1] = '') then
    begin
      MsgBox('Enter the user name and password.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if AuthPage.Values[1] and (Trim(CredPage.Values[2]) = '') then
    begin
      MsgBox('Windows authentication needs the domain (or the SQL Server computer name for a local account).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if not RunTool('test-sql', 'Connecting to SQL Server and reading the eSSL database structure...', Msg) then
    begin
      MsgBox('SQL Server connection failed:' + #13#10#13#10 + Msg, mbError, MB_OK);
      Result := False;
      Exit;
    end;
    MsgBox('SQL Server connection succeeded.' + #13#10#13#10 + Msg, mbInformation, MB_OK);
  end;

  if CurPageID = SyncPage.ID then
  begin
    N := StrToIntDef(Trim(SyncPage.Values[0]), -1);
    if (N < 5) or (N > 300) then
    begin
      MsgBox('The synchronisation interval must be between 5 and 300 seconds.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    N := StrToIntDef(Trim(SyncPage.Values[1]), -1);
    if (N < 0) or (N > 730) then
    begin
      MsgBox('The history must be between 0 and 730 days.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if not RunTool('setup', 'Registering with the HRMS and saving the configuration...', Msg) then
    begin
      MsgBox('The configuration was not saved:' + #13#10#13#10 + Msg, mbError, MB_OK);
      Result := False;
      Exit;
    end;
    ConfigApplied := True;
    MsgBox(Msg, mbInformation, MB_OK);
  end;
end;

function ServiceExists(): Boolean;
var
  Code: Integer;
begin
  Result := Exec(ExpandConstant('{sys}\sc.exe'), 'query {#ServiceId}', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  // Upgrade: stop the running service so its files can be replaced.
  if ServiceExists() and FileExists(ExpandConstant('{app}\{#ServiceId}.exe')) then
    Exec(ExpandConstant('{app}\{#ServiceId}.exe'), 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  Wrapper: String;
begin
  if CurStep <> ssPostInstall then Exit;
  Wrapper := ExpandConstant('{app}\{#ServiceId}.exe');
  WizardForm.StatusLabel.Caption := 'Installing the Windows service...';
  if ServiceExists() then
    Exec(Wrapper, 'refresh', '', SW_HIDE, ewWaitUntilTerminated, Code)
  else
  begin
    if not Exec(Wrapper, 'install', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    begin
      MsgBox('The Windows service could not be installed (code ' + IntToStr(Code) + '). Run "Start Service" from the Start menu as administrator, or see the installation guide.', mbError, MB_OK);
      Exit;
    end;
  end;
  // Apply the recovery policy also when the process exits with an error code.
  Exec(ExpandConstant('{sys}\sc.exe'), 'failureflag {#ServiceId} 1', '', SW_HIDE, ewWaitUntilTerminated, Code);
  if ExistingConfig() then
  begin
    WizardForm.StatusLabel.Caption := 'Starting the service...';
    if not Exec(Wrapper, 'start', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
      MsgBox('The service was installed but did not start (code ' + IntToStr(Code) + '). Use "Service Status" and "Collect Diagnostics" from the Start menu.', mbError, MB_OK);
  end
  else
    MsgBox('The service is installed but not configured yet. Run "Configure Biometric Sync" from the Start menu.', mbInformation, MB_OK);
end;

function CountFiles(const Dir, Mask: String): Integer;
var
  F: TFindRec;
begin
  Result := 0;
  if FindFirst(Dir + '\' + Mask, F) then
  try
    repeat
      Result := Result + 1;
    until not FindNext(F);
  finally
    FindClose(F);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Pending: Integer;
  Question: String;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if not DirExists(DataDir()) then Exit;
  Pending := CountFiles(DataDir() + '\queue', 'seg-*.json');
  Question := 'Also delete the configuration, encrypted credentials, logs and synchronisation state in' + #13#10 + DataDir() + '?';
  if Pending > 0 then
    Question := Question + #13#10#13#10 + 'WARNING: ' + IntToStr(Pending) + ' batch(es) of attendance have not been uploaded yet. They will be lost if you delete this data. Choose No, fix the connection and reinstall to upload them.';
  if UninstallSilent() then Exit;
  if MsgBox(Question, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
    DelTree(DataDir(), True, True, True);
end;
