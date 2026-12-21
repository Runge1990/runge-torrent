param(
  [string]$Source = "C:\Users\Administrator.DESKTOP-VIVLMOS\DoubaoWork\chats\2026-12-20\new-chat-1\RungeTorrent\public\assets\logo-icon.png",
  [string]$Out    = "C:\Users\Administrator.DESKTOP-VIVLMOS\DoubaoWork\chats\2026-12-20\new-chat-1\RungeTorrent\public\assets\icon.ico"
)
Add-Type -AssemblyName System.Drawing

$sizes = @(16,24,32,48,64,128,256)
$src = New-Object System.Drawing.Bitmap($Source, $true)
$entries = @()

foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($src, (New-Object System.Drawing.Rectangle(0,0,$s,$s)))
  $g.Dispose()
  $bmp.Save("$env:TEMP\_ico_$s.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  # 以 BGRA 自下而上组装 BMP 条目
  $t = New-Object System.Drawing.Bitmap("$env:TEMP\_ico_$s.png")
  $rect = New-Object System.Drawing.Rectangle(0,0,$s,$s)
  $data = $t.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $stride = $data.Stride
  $buf = New-Object byte[] ($stride * $s)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buf, 0, $buf.Length)
  $t.UnlockBits($data)

  $maskRow = [int][Math]::Ceiling($s / 32) * 4
  $imgSize = 40 + ($s * $s * 4) + ($maskRow * $s)
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  $bw.Write([int]40); $bw.Write([int]$s); $bw.Write([int]($s*2))
  $bw.Write([int16]1); $bw.Write([int16]32); $bw.Write([int]0)
  $bw.Write([int]($s*$s*4 + $maskRow*$s)); $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0)
  for ($y = $s-1; $y -ge 0; $y--) {
    $rowOff = $y * $stride
    for ($x = 0; $x -lt $s; $x++) {
      $i = $rowOff + $x*4
      # Format32bppArgb 在内存里就是 B,G,R,A 字节序，与 BMP 条目一致，原序写入即可
      $bw.Write([byte]$buf[$i]); $bw.Write([byte]$buf[$i+1]); $bw.Write([byte]$buf[$i+2]); $bw.Write([byte]$buf[$i+3])
    }
  }
  $mask = New-Object byte[] ($maskRow * $s)
  for ($y = 0; $y -lt $s; $y++) {
    $rowOff = $y * $stride
    $mOff = ($s-1-$y) * $maskRow
    for ($x = 0; $x -lt $s; $x++) {
      $a = $buf[$rowOff + $x*4 + 3]
      if ($a -lt 128) { $mask[$mOff + [int][Math]::Floor($x/8)] = $mask[$mOff + [int][Math]::Floor($x/8)] -bor (0x80 -shr ($x % 8)) }
    }
  }
  $bw.Write($mask)
  $bw.Flush()
  $entries += ,@($s, $imgSize, $ms.ToArray())
  $bw.Dispose(); $ms.Dispose(); $t.Dispose()
}

$outMs = New-Object System.IO.MemoryStream
$obw = New-Object System.IO.BinaryWriter($outMs)
$obw.Write([int16]0); $obw.Write([int16]1); $obw.Write([int16]$entries.Count)
$offset = 6 + 16*$entries.Count
foreach ($e in $entries) {
  $s = $e[0]; $sz = $e[1]
  $obw.Write([byte]($(if ($s -ge 256) {0} else {$s})))
  $obw.Write([byte]($(if ($s -ge 256) {0} else {$s})))
  $obw.Write([byte]0); $obw.Write([byte]0)
  $obw.Write([int16]1); $obw.Write([int16]32)
  $obw.Write([int]$sz); $obw.Write([int]$offset)
  $offset += $sz
}
foreach ($e in $entries) { $obw.Write([byte[]]$e[2]) }
$obw.Flush()
[System.IO.File]::WriteAllBytes($Out, $outMs.ToArray())
$obw.Dispose(); $outMs.Dispose()
$src.Dispose()
"ico written: $Out ($((Get-Item $Out).Length) bytes, $($entries.Count) entries)"
