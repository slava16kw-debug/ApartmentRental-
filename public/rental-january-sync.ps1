param([switch]$Run, [string]$WorkbookPath)

$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:LOCALAPPDATA 'RentalApartKW'
$configPath = Join-Path $directory 'January2027.json'
$logPath = Join-Path $directory 'January2027.log'
$endpoint = 'https://rental-apart-kw-telegram.vercel.app/api/excel-january'
$firstColumn = @{ p231 = 4; p741 = 11; p17 = 18 }
$apartmentNumber = @{ p231 = 231; p741 = 741; p17 = 17 }
$resourceOffset = @{ water = 0; gas = 1; power = 2 }

function Write-SyncLog([string]$Message) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 128KB) {
        Clear-Content -LiteralPath $logPath
    }
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    Write-Host $Message
}

function Get-ConfirmedReadings([securestring]$Key) {
    $plain = [System.Net.NetworkCredential]::new('', $Key).Password
    try {
        $response = Invoke-RestMethod -Uri $endpoint -Method Get -Headers @{ Authorization = "Bearer $plain" } -MaximumRedirection 0 -TimeoutSec 35
    } catch {
        $status = $_.Exception.Response
        if ($null -ne $status -and [int]$status.StatusCode -eq 403) {
            throw 'Ключ переноса отклонён. Создайте новый ключ в Rental Apart KW и повторите установку.'
        }
        throw 'Не удалось получить показания из Rental Apart KW. Проверьте интернет и повторите позже.'
    } finally { $plain = $null }
    if ($response.date -cne '2027-01-01' -or $null -eq $response.readings) { throw 'Получены данные за другой период.' }
    return $response.readings
}

function Update-Original([string]$Path, [object[]]$Readings, [switch]$CheckOnly) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Файл Google Диска недоступен. Проверьте, запущен ли Google Диск.' }
    if (Get-Process -Name EXCEL -ErrorAction SilentlyContinue) { throw 'Закройте Excel. Перенос повторится при следующем запуске.' }
    $excel = $null
    $book = $null
    try {
        $excel = New-Object -ComObject Excel.Application
        $excel.Visible = $false
        $excel.DisplayAlerts = $false
        $excel.EnableEvents = $false
        $excel.AutomationSecurity = 3
        $book = $excel.Workbooks.Open($Path, 0, [bool]$CheckOnly)
        if (!$CheckOnly -and $book.ReadOnly) { throw 'Файл открыт только для чтения или занят. Изменения не записаны.' }
        $sheet = $book.Worksheets.Item('2027')
        foreach ($property in $firstColumn.Keys) {
            $column = $firstColumn[$property]
            if ($sheet.Cells.Item(23, $column).Value2 -ne $apartmentNumber[$property] -or
                $sheet.Cells.Item(26, ($column - 1)).Value2 -cne 'Январь' -or
                $sheet.Cells.Item(25, $column).Value2 -cne 'Хол.вода' -or
                $sheet.Cells.Item(25, ($column + 1)).Value2 -cne 'Газ' -or
                $sheet.Cells.Item(25, ($column + 2)).Value2 -cne 'Электричество') {
                throw 'В листе «2027» не совпали номера квартир или заголовки января. Изменения не записаны.'
            }
        }
        if ($CheckOnly) { return 0 }
        $pending = @{}
        $seen = @{}
        foreach ($reading in $Readings) {
            if (!$firstColumn.ContainsKey([string]$reading.property) -or !$resourceOffset.ContainsKey([string]$reading.type) -or
                $null -eq $reading.value -or $reading.value -is [string] -or $reading.value -is [bool]) {
                throw 'Показание содержит неизвестную квартиру, ресурс или неверное значение.'
            }
            $value = [double]$reading.value
            if ([double]::IsNaN($value) -or [double]::IsInfinity($value) -or $value -lt 0 -or $value -gt 1e10) { throw 'Значение показания вне допустимого диапазона.' }
            $column = $firstColumn[$reading.property] + $resourceOffset[$reading.type]
            if ($seen.ContainsKey($column)) { throw 'Получено два показания для одной ячейки.' }
            $seen[$column] = $true
            $cell = $sheet.Cells.Item(26, $column)
            if ($cell.HasFormula) { throw "В $($cell.Address()) есть формула. Изменения не записаны." }
            $old = $cell.Value2
            if ($null -ne $old -and !($old -is [string] -and $old -ceq '')) {
                if ($old -is [double] -and $old -eq $value) { continue }
                throw "В $($cell.Address()) уже стоит другое значение. Сверьте запись в приложении и Excel. Изменения не записаны."
            }
            $pending[$column] = $value
        }
        foreach ($column in $pending.Keys) {
            $cell = $sheet.Cells.Item(26, $column)
            $cell.Value2 = [double]$pending[$column]
            $cell.Interior.Pattern = 1
            $cell.Interior.Color = 65535
        }
        if ($pending.Count -gt 0) {
            $book.Save()
            $book.Close($false)
            $book = $null
            $book = $excel.Workbooks.Open($Path, 0, $true)
            $sheet = $book.Worksheets.Item('2027')
            foreach ($column in $pending.Keys) {
                $cell = $sheet.Cells.Item(26, $column)
                if ($cell.Value2 -ne $pending[$column] -or $cell.Interior.Color -ne 65535) {
                    throw 'Не удалось подтвердить сохранённые значения в локальном файле.'
                }
            }
        }
        return $pending.Count
    } finally {
        try { if ($null -ne $book) { $book.Close($false) } } finally {
            if ($null -ne $excel) {
                $excel.Quit()
                [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($excel)
            }
        }
    }
}

try {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    if ($Run) {
        if ((Get-Date) -ge [datetime]'2027-02-01') { exit 0 }
        $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $key = ConvertTo-SecureString $config.Key
        $readings = @(Get-ConfirmedReadings $key)
        if ($readings.Count -eq 0) { exit 0 }
        $count = Update-Original -Path $config.Path -Readings $readings
        if ($count -gt 0) { Write-SyncLog "Проверено в локальном файле: записано ячеек $count. Google Диск синхронизирует изменения." }
        exit 0
    }

    if (!$WorkbookPath) { $WorkbookPath = Read-Host 'Вставьте путь к исходному XLSX' }
    $fullPath = (Resolve-Path -LiteralPath ($WorkbookPath.Trim().Trim('"'))).ProviderPath
    if ([IO.Path]::GetExtension($fullPath) -ine '.xlsx') { throw 'Нужно выбрать исходный файл XLSX.' }
    $key = Read-Host 'Вставьте ключ из Rental Apart KW' -AsSecureString
    $null = @(Get-ConfirmedReadings $key)
    $null = Update-Original -Path $fullPath -CheckOnly

    $installedScript = Join-Path $directory 'RentalJanuarySync.ps1'
    if ($PSCommandPath -ne $installedScript) { Copy-Item -LiteralPath $PSCommandPath -Destination $installedScript -Force }
    Unblock-File -LiteralPath $installedScript
    @{ Path = $fullPath; Key = (ConvertFrom-SecureString $key) } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
    $action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File `"$installedScript`" -Run"
    $start = [datetime]'2027-01-01T09:00:00'
    if ($start -lt (Get-Date)) { $start = (Get-Date).AddMinutes(2) }
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 31)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName 'Rental Apart KW - January 2027' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Write-SyncLog 'Лист «2027» и подключение проверены. Перенос установлен.'
} catch {
    Write-SyncLog $_.Exception.Message
    if (!$Run) { Read-Host 'Нажмите Enter, чтобы закрыть' | Out-Null }
    exit 1
}
if (!$Run) { Read-Host 'Нажмите Enter, чтобы закрыть' | Out-Null }
