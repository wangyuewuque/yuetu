param([switch]$OneShot, [string]$Path, [string]$Lang = 'auto', [switch]$Probe)

# 常驻版 OCR 服务：启动一次，之后从 stdin 逐行读请求、往 stdout 逐行写结果。
# 以前每点一次「识别」都要重新起一个 PowerShell（冷启动 800~1700ms，
# 大头全花在 Add-Type / WinRT 类型装配上），常驻之后这部分只付一次。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($op, $type) {
  $asTask = $asTaskGeneric.MakeGenericMethod($type)
  $task = $asTask.Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

function Get-Langs {
  $names = @()
  foreach ($l in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) { $names += $l.LanguageTag }
  return $names
}

# 引擎按语言缓存：同一个语言第二次识别不用再 TryCreate
$engines = @{}
function Get-Engine($tag) {
  if ($tag -eq 'auto' -or -not $tag) {
    if (-not $engines['__auto']) { $engines['__auto'] = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    return $engines['__auto']
  }
  if ($engines.ContainsKey($tag)) { return $engines[$tag] }
  $e = $null
  try {
    $language = New-Object Windows.Globalization.Language $tag
    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
  } catch { $e = $null }
  $engines[$tag] = $e
  return $e
}

function Invoke-Ocr($file, $lang) {
  $engine = Get-Engine $lang
  if (-not $engine) {
    $names = (Get-Langs) -join ','
    $code = if ($lang -eq 'auto' -or -not $lang) { 'no-engine' } else { 'no-lang' }
    return [pscustomobject]@{ ok = $false; error = $code; langs = $names }
  }
  $sf = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($file)) ([Windows.Storage.StorageFile])
  $stream = Await ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  } finally {
    $stream.Dispose()
  }

  $lines = @()
  $words = @()
  $texts = @()
  foreach ($line in $result.Lines) {
    $texts += $line.Text
    $lx = [double]::MaxValue; $ly = [double]::MaxValue; $lr = 0.0; $lb = 0.0
    foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      if ($r.X -lt $lx) { $lx = $r.X }
      if ($r.Y -lt $ly) { $ly = $r.Y }
      if (($r.X + $r.Width) -gt $lr) { $lr = $r.X + $r.Width }
      if (($r.Y + $r.Height) -gt $lb) { $lb = $r.Y + $r.Height }
      $words += [pscustomobject]@{
        t = $w.Text
        x = [int][math]::Round($r.X)
        y = [int][math]::Round($r.Y)
        w = [int][math]::Round($r.Width)
        h = [int][math]::Round($r.Height)
      }
    }
    if ($lx -eq [double]::MaxValue) { $lx = 0; $ly = 0; $lr = 0; $lb = 0 }
    $lines += [pscustomobject]@{
      t = $line.Text
      x = [int][math]::Round($lx)
      y = [int][math]::Round($ly)
      w = [int][math]::Round($lr - $lx)
      h = [int][math]::Round($lb - $ly)
    }
  }
  return [pscustomobject]@{
    ok    = $true
    lang  = $engine.RecognizerLanguage.LanguageTag
    lines = $lines
    words = $words
    text  = ($texts -join [char]10)
  }
}

function Write-Line($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 6 -Compress))
  [Console]::Out.Flush()
}

# ---- 一次性模式：兼容旧的命令行用法 ----
if ($OneShot) {
  if ($Probe) { Write-Line ([pscustomobject]@{ ok = ((Get-Langs).Count -gt 0); langs = ((Get-Langs) -join ',') }); exit 0 }
  try { Write-Line (Invoke-Ocr $Path $Lang) } catch { Write-Line ([pscustomobject]@{ ok = $false; error = "$($_.Exception.Message)" }) }
  exit 0
}

if ($Probe) { Write-Line ([pscustomobject]@{ ok = ((Get-Langs).Count -gt 0); langs = ((Get-Langs) -join ','); error = '' }); exit 0 }

# ---- 常驻模式 ----
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }          # 父进程关掉 stdin，正常退出
  $line = $line.Trim()
  if ($line -eq '') { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    if ($req.probe) {
      Write-Line ([pscustomobject]@{ id = $id; ok = ((Get-Langs).Count -gt 0); langs = ((Get-Langs) -join ',') })
      continue
    }
    $res = Invoke-Ocr $req.path $req.lang
    $res | Add-Member -NotePropertyName id -NotePropertyValue $id -Force
    Write-Line $res
  } catch {
    Write-Line ([pscustomobject]@{ id = $id; ok = $false; error = "$($_.Exception.Message)" })
  }
}
