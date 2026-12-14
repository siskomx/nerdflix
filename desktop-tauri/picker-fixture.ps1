param(
    [Parameter(Mandatory)]
    [int]$ProcessId,
    [string]$SelectedFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PickerFixtureNative {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    private delegate bool EnumChild(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr window, EnumChild callback, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")]
    public static extern IntPtr SetText(IntPtr window, uint message, IntPtr unused, string text);

    public static IntPtr FindFileNameEdit(IntPtr dialog) {
        IntPtr field = IntPtr.Zero;
        EnumChildWindows(dialog, (child, unused) => {
            if (GetDlgCtrlID(child) != 1148) return true;
            if (IsEdit(child)) {
                field = child;
            } else {
                EnumChildWindows(child, (descendant, ignored) => {
                    if (!IsEdit(descendant)) return true;
                    field = descendant;
                    return false;
                }, IntPtr.Zero);
            }
            return field == IntPtr.Zero;
        }, IntPtr.Zero);
        return field;
    }

    private static bool IsEdit(IntPtr window) {
        var name = new StringBuilder(32);
        GetClassName(window, name, name.Capacity);
        return name.ToString() == "Edit";
    }
}
"@

$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$owner = [System.Windows.Automation.PropertyCondition]::new($element::ProcessIdProperty, $ProcessId)
$kind = [System.Windows.Automation.PropertyCondition]::new(
    $element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window
)
$popup = [System.Windows.Automation.PropertyCondition]::new($element::ClassNameProperty, '#32770')
$deadline = [DateTime]::UtcNow.AddSeconds(8)
do {
    $windows = @($element::RootElement.FindAll($scope::Children, $owner))
    foreach ($ownerWindow in $windows) {
        $nested = $ownerWindow.FindAll($scope::Descendants, $kind)
        $dialog = @($ownerWindow) + @($nested) | Where-Object {
            $_.Current.ProcessId -eq $ProcessId -and $_.Current.Name -eq 'Choose files to upload'
        } | Select-Object -First 1
        if (!$dialog) {
            $dialog = $ownerWindow.FindFirst($scope::Descendants, [System.Windows.Automation.AndCondition]::new($owner, $popup))
        }
        if ($dialog) { break }
    }
    if ($dialog) { break }
    Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)

if (!$dialog) {
    $titles = ($windows | ForEach-Object { $_.Current.Name }) -join ', '
    throw "The fixture process did not open its native file picker. Windows: $titles"
}

$handle = [IntPtr]::new($dialog.Current.NativeWindowHandle)
[uint32]$actualOwner = 0
[PickerFixtureNative]::GetWindowThreadProcessId($handle, [ref]$actualOwner) | Out-Null
if ($handle -eq [IntPtr]::Zero -or $actualOwner -ne $ProcessId -or $dialog.Current.ClassName -ne '#32770') {
    throw 'The native dialog does not belong to the expected fixture process.'
}

if ($SelectedFile) {
    $filePath = (Get-Item -LiteralPath $SelectedFile).FullName
    $field = $dialog.FindFirst($scope::Descendants, [System.Windows.Automation.PropertyCondition]::new(
        $element::AutomationIdProperty, '1148'
    ))
    $value = $null
    if ($field -and $field.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
        $value.SetValue($filePath)
    } else {
        $edit = [PickerFixtureNative]::FindFileNameEdit($handle)
        if ($edit -eq [IntPtr]::Zero) { throw 'The file name control was unavailable in the fixture dialog.' }
        if ([PickerFixtureNative]::SetText($edit, 0x000c, [IntPtr]::Zero, $filePath) -eq [IntPtr]::Zero) {
            throw 'The fixture did not accept the selected file name.'
        }
    }
    $open = $dialog.FindFirst($scope::Descendants, [System.Windows.Automation.PropertyCondition]::new(
        $element::AutomationIdProperty, '1'
    ))
    if (!$open) { throw 'The Open button was unavailable in the fixture dialog.' }
    $opened = [PickerFixtureNative]::PostMessage($handle, 0x0111, [IntPtr]::new(1), [IntPtr]::new($open.Current.NativeWindowHandle))
    if (!$opened) { throw 'The fixture dialog did not accept its Open command.' }
} elseif (![PickerFixtureNative]::PostMessage($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw 'The fixture dialog did not accept its Close command.'
}

$deadline = [DateTime]::UtcNow.AddSeconds(5)
while ([PickerFixtureNative]::IsWindow($handle) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
}
if ([PickerFixtureNative]::IsWindow($handle)) { throw 'The fixture native picker remained open.' }
