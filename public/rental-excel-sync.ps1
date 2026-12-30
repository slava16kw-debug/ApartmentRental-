param([switch]$Run, [string]$WorkbookPath)

$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:LOCALAPPDATA 'RentalApartKW'
$configPath = Join-Path $directory 'WorkbookSync.json'
$logPath = Join-Path $directory 'WorkbookSync.log'
$endpoint = 'https://rental-apart-kw-telegram.vercel.app/api/excel-sync'
$months = 'Январь Февраль Март Апрель Май Июнь Июль Август Сентябрь Октябрь Ноябрь Декабрь'.Split(' ')
$ledgerPath = Join-Path $directory 'WorkbookSync-written.json' 
$apartmentNumber = @{ p231 = 231; p741 = 741; p17 = 17 }
$resourceOffset = @{ water = 0; gas = 1; power = 2; rent = 3 }

function Write-SyncLog([string]$Message) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 128KB) {
        Clear-Content -LiteralPath $logPath
    }
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    Write-Host $Message
}

function Get-ConfirmedRecords([securestring]$Key) {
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
    if ($response.version -ne 1 -or $null -eq $response.records) { throw 'Неизвестный формат данных для Excel.' }
    return $response.records
}

function Get-WorkbookLayout($Sheet) {
    $grid = $Sheet.Range('A1:AX150').Value2
    $layout = @{}
    for ($row = 1; $row -le 138; $row++) {
        for ($column = 1; $column -le 46; $column++) {
            if (([string]$grid[$row,$column]).Trim() -cne 'Месяц' -or
                $grid[$row,($column+1)] -cne 'Хол.вода' -or
                $grid[$row,($column+2)] -cne 'Газ' -or
                $grid[$row,($column+3)] -cne 'Электричество') { continue }
            for ($month = 1; $month -le 12; $month++) {
                if ($grid[($row+$month),$column] -cne $months[$month-1]) { break }
            }
            if ($month -ne 13) { continue }
            $numbers = @()
            $rentColumn = $false
            for ($header = [Math]::Max(1, $row-9); $header -le $row; $header++) {
                $numbers += $grid[$header,($column+1)]
                if ([string]$grid[$header,($column+4)] -match '^(забрал|аренда|на сбере)') { $rentColumn = $true }
            }
            foreach ($property in $apartmentNumber.Keys) {
                if ($numbers -notcontains [double]$apartmentNumber[$property]) { continue }
                if ($layout.ContainsKey($property)) { throw "На листе $($Sheet.Name) есть повторяющийся блок квартиры." }
                $layout[$property] = @{ Row = $row; Column = $column+1; Rent = $rentColumn }
            }
        }
    }
    return $layout
}

function Read-SyncLedger {
    $written = @{}
    if (Test-Path -LiteralPath $ledgerPath) {
        $json = Get-Content -LiteralPath $ledgerPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($entry in $json.PSObject.Properties) { $written[$entry.Name] = $entry.Value }
    }
    return $written
}

function Update-Original([string]$Path, [object[]]$Records, [switch]$CheckOnly) {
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
        if (!$CheckOnly -and $book.ReadOnly) { throw 'Файл доступен только для чтения или занят.' }
        if ($CheckOnly) {
            $layout = Get-WorkbookLayout ($book.Worksheets.Item('2027'))
            if ($layout.Count -ne $apartmentNumber.Count) { throw 'В листе «2027» не найдены все три квартиры.' }
            return 0
        }

        $sheets = @{}
        foreach ($worksheet in $book.Worksheets) { $sheets[[string]$worksheet.Name] = $worksheet }
        $years = @{}
        $pending = @{}
        $seen = @{}
        $written = Read-SyncLedger
        foreach ($record in $Records) {
            if ($record.period -cnotmatch '^20\d{2}-(0[1-9]|1[0-2])$' -or !$apartmentNumber.ContainsKey([string]$record.property) -or
                !$resourceOffset.ContainsKey([string]$record.type) -or $null -eq $record.value -or $record.value -is [string] -or $record.value -is [bool]) {
                throw 'Некорректная запись для Excel.'
            }
            $value = [double]$record.value
            if ([double]::IsNaN($value) -or [double]::IsInfinity($value) -or $value -lt 0 -or $value -gt 1e10) { throw 'Число вне допустимого диапазона.' }
            $period = [string]$record.period
            $year = $period.Substring(0,4)
            if (!$years.ContainsKey($year)) {
                $sheet = $sheets[$year]
                if ($null -eq $sheet) {
                    Write-SyncLog "В книге нет листа «$year»."
                    $years[$year] = $false
                } else {
                    $years[$year] = @{ Sheet = $sheet; Layout = (Get-WorkbookLayout $sheet) }
                }
            }
            if (!$years[$year]) { continue }
            $sheet = $years[$year].Sheet
            $block = $years[$year].Layout[$record.property]
            if (!$block -or ($record.type -eq 'rent' -and !$block.Rent)) {
                Write-SyncLog "На листе $year не найдена ячейка для $($record.property), $($record.type)."
                continue
            }
            $row = $block.Row + [int]$period.Substring(5,2)
            $column = $block.Column + $resourceOffset[$record.type]
            $cell = $sheet.Cells.Item($row,$column)
            $address = "$year!" + $cell.Address()
            $key = "$period/$($record.property)/$($record.type)"
            if ($seen.ContainsKey($address)) { throw "Две записи претендуют на $address." }
            $seen[$address] = $true
            if ($cell.HasFormula) { Write-SyncLog "Сохранена формула в $address."; continue }
            $old = $cell.Value2
            if ($old -is [double] -and $old -eq $value) { continue }
            $blank = $null -eq $old -or ($old -is [string] -and $old -ceq '')
            $previous = $written[$key]
            $stillOwn = $previous -and $previous.address -eq $address -and $old -is [double] -and $old -eq [double]$previous.value -and $cell.Interior.Color -eq 65535
            if (!$blank -and !$stillOwn) {
                Write-SyncLog "Расхождение в $address. Существующее значение сохранено."
                continue
            }
            $pending[$key] = @{ Year = $year; Row = $row; Column = $column; Value = $value; Address = $address }
        }
        if ($pending.Count -eq 0) { return 0 }
        foreach ($entry in $pending.Values) {
            $cell = $years[$entry.Year].Sheet.Cells.Item($entry.Row,$entry.Column)
            $cell.Value2 = [double]$entry.Value
            $cell.Interior.Pattern = 1
            $cell.Interior.Color = 65535
        }
        $book.Save()
        $book.Close($false)
        $book = $null
        $book = $excel.Workbooks.Open($Path, 0, $true)
        foreach ($key in $pending.Keys) {
            $entry = $pending[$key]
            $cell = $book.Worksheets.Item($entry.Year).Cells.Item($entry.Row,$entry.Column)
            if ($cell.Value2 -ne $entry.Value -or $cell.Interior.Color -ne 65535) {
                throw "Не удалось подтвердить сохранение в $($entry.Address)."
            }
            $written[$key] = @{ value = $entry.Value; address = $entry.Address }
        }
        $temporaryLedger = "$ledgerPath.tmp"
        $written | ConvertTo-Json | Set-Content -LiteralPath $temporaryLedger -Encoding UTF8
        if (Test-Path -LiteralPath $ledgerPath) {
            [IO.File]::Replace($temporaryLedger, $ledgerPath, $null)
        } else {
            Move-Item -LiteralPath $temporaryLedger -Destination $ledgerPath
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
        $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $key = ConvertTo-SecureString $config.Key
        $records = @(Get-ConfirmedRecords $key)
        if ($records.Count -eq 0) { exit 0 }
        $count = Update-Original -Path $config.Path -Records $records
        if ($count -gt 0) { Write-SyncLog "В исходном файле проверено ячеек: $count. Google Диск синхронизирует изменения." }
        exit 0
    }

    $previousConfig = $null
    if (Test-Path -LiteralPath $configPath) { $previousConfig = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    if (!$WorkbookPath -and $previousConfig) { $WorkbookPath = $previousConfig.Path }
    if (!$WorkbookPath) {
        $januaryConfig = Join-Path $directory 'January2027.json'
        if (Test-Path -LiteralPath $januaryConfig) {
            $WorkbookPath = (Get-Content -LiteralPath $januaryConfig -Raw -Encoding UTF8 | ConvertFrom-Json).Path
        }
    }
    if (!$WorkbookPath) { $WorkbookPath = Read-Host 'Вставьте путь к исходному XLSX' }
    $fullPath = (Resolve-Path -LiteralPath ($WorkbookPath.Trim().Trim('"'))).ProviderPath
    if ([IO.Path]::GetExtension($fullPath) -ine '.xlsx') { throw 'Нужно выбрать исходный файл XLSX.' }
    if ($previousConfig -and $previousConfig.Path -ine $fullPath) { throw 'Для переноса ранее выбран другой исходный файл. Проверьте путь.' }
    $key = Read-Host 'Вставьте новый ключ переноса из Rental Apart KW' -AsSecureString
    $null = @(Get-ConfirmedRecords $key)
    $null = Update-Original -Path $fullPath -CheckOnly

    $installedScript = Join-Path $directory 'RentalExcelSync.ps1'
    if ($PSCommandPath -ne $installedScript) { Copy-Item -LiteralPath $PSCommandPath -Destination $installedScript -Force }
    Unblock-File -LiteralPath $installedScript
    @{ Path = $fullPath; Key = (ConvertFrom-SecureString $key) } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
    $action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File `"$installedScript`" -Run"
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddMinutes(5))
    $trigger.Repetition = New-CimInstance -Namespace 'Root/Microsoft/Windows/TaskScheduler' -ClassName MSFT_TaskRepetitionPattern -ClientOnly -Property @{ Interval = 'PT1H'; Duration = 'P1D'; StopAtDurationEnd = $false }
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $taskName = 'Rental Apart KW - Excel Sync'
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    if (Get-ScheduledTask -TaskName 'Rental Apart KW - January 2027' -ErrorAction SilentlyContinue) {
        Disable-ScheduledTask -TaskName 'Rental Apart KW - January 2027' | Out-Null
    }
    Start-ScheduledTask -TaskName $taskName
    Write-SyncLog 'Связь и структура листа «2027» проверены. Постоянный перенос установлен.'
} catch {
    Write-SyncLog $_.Exception.Message
    if (!$Run) { Read-Host 'Нажмите Enter, чтобы закрыть' | Out-Null }
    exit 1
}
if (!$Run) { Read-Host 'Нажмите Enter, чтобы закрыть' | Out-Null }
