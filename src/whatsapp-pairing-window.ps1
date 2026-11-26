$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$entry = Join-Path $PSScriptRoot 'whatsapp.js'
$authDirectory = if ($env:AUTO_VENIO_WHATSAPP_AUTH) {
    [IO.Path]::GetFullPath($env:AUTO_VENIO_WHATSAPP_AUTH)
} else {
    Join-Path ([Environment]::GetFolderPath('UserProfile')) '.local/share/auto-venio/whatsapp'
}
$imagePath = Join-Path $authDirectory 'pairing.png'
$script:pairing = $null
$script:imageVersion = $null

$window = [Windows.Markup.XamlReader]::Parse(@'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Link WhatsApp" Width="440" SizeToContent="Height"
        WindowStartupLocation="CenterScreen" ResizeMode="NoResize"
        FontFamily="Segoe UI" Background="#F5F8F6">
    <StackPanel Margin="24">
        <TextBlock Text="Link WhatsApp" FontSize="22" FontWeight="SemiBold" Foreground="#18362B"/>
        <TextBlock Margin="0,8,0,18" FontSize="14" TextWrapping="Wrap"
                   Text="On your phone, open WhatsApp, then Linked Devices and Link a Device."/>
        <Border Background="White" Height="340" CornerRadius="8">
            <Image x:Name="PairingImage" Width="324" Height="324"
                   RenderOptions.BitmapScalingMode="NearestNeighbor"
                   AutomationProperties.Name="WhatsApp device linking QR code"/>
        </Border>
        <TextBlock x:Name="Status" Margin="0,14,0,12" TextWrapping="Wrap" FontSize="13"/>
        <Button x:Name="Retry" Content="Get a new code" Padding="12,6" HorizontalAlignment="Left"/>
    </StackPanel>
</Window>
'@)

$image = $window.FindName('PairingImage')
$status = $window.FindName('Status')
$retry = $window.FindName('Retry')

function Stop-Pairing {
    if ($script:pairing -and -not $script:pairing.HasExited) {
        $script:pairing.Kill()
        $script:pairing.WaitForExit()
    }
}

function Start-Pairing {
    Stop-Pairing
    if (Test-Path -LiteralPath $imagePath) { Remove-Item -LiteralPath $imagePath -Force }
    $image.Source = $null
    $script:imageVersion = $null
    $status.Text = 'Connecting to WhatsApp...'
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node
    $start.Arguments = '"' + $entry + '" link'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $script:pairing = [Diagnostics.Process]::Start($start)
    $timer.Start()
}

$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(400)
$timer.Add_Tick({
    if ($script:pairing.HasExited) {
        $timer.Stop()
        $image.Source = $null
        $status.Text = if ($script:pairing.ExitCode -eq 0) {
            $retry.Visibility = 'Collapsed'
            'WhatsApp linked successfully. You can close this window.'
        } else {
            'Linking stopped. Get a new code to try again.'
        }
        return
    }

    $file = Get-Item -LiteralPath $imagePath -ErrorAction SilentlyContinue
    if (-not $file -or $file.LastWriteTimeUtc -eq $script:imageVersion) { return }
    try {
        $bytes = [IO.File]::ReadAllBytes($imagePath)
        $stream = [IO.MemoryStream]::new($bytes)
        try {
            $bitmap = [Windows.Media.Imaging.BitmapImage]::new()
            $bitmap.BeginInit()
            $bitmap.StreamSource = $stream
            $bitmap.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
            $bitmap.EndInit()
            $image.Source = $bitmap
        } finally { $stream.Dispose() }
        $script:imageVersion = $file.LastWriteTimeUtc
        $status.Text = 'Scan this code with WhatsApp. It refreshes automatically.'
    } catch {
        # The next tick can load an image if it was being replaced during this read.
    }
})

$retry.Add_Click({ Start-Pairing })
$window.Add_Loaded({
    Start-Pairing
    $window.Activate() | Out-Null
})
$window.Add_Closed({
    $timer.Stop()
    Stop-Pairing
    if (Test-Path -LiteralPath $imagePath) { Remove-Item -LiteralPath $imagePath -Force }
})
$window.ShowDialog() | Out-Null
