# Nerdflix Roku receiver

The receiver plays library videos sent from Nerdflix on another device. It uses Nerdflix pairing and Connect polling, so keep the Roku channel open while sending or controlling playback.

## Build and install

1. From the repository root, run `powershell -File .\roku\build.ps1`. This creates `roku/nerdflix-roku.zip`.
2. Enable Developer Mode on the Roku and open its Development Application Installer from a computer on the same network. Upload and install the ZIP. [Roku sideload instructions](https://developer.roku.com/dev/docs/developer-setup)
3. On the Roku, press **OK** and enter the Nerdflix server address, including `http://` or `https://` and the port if applicable. Use HTTPS with a certificate trusted by the Roku when available. Use plain HTTP only on a trusted private network because it sends the pairing and session credentials without encryption. With HTTP, the Roku must also be able to reach the server's advertised LAN address for playback.
4. Approve the on-screen pairing code from the adult Nerdflix profile you will cast from. The channel stores the server and session token in its local registry. Revoke the paired device in Nerdflix to end its access.
5. In the same Nerdflix profile, select **Nerdflix Roku** as the playback destination for a library video.

On the Roku remote, use **Play/Pause** or **OK** to toggle playback, **Left/Right** to seek 15 seconds, and **Back** to stop. From the receiver screen, **OK** opens server setup.

The channel supports compatible H.264/AAC MP4 files directly and HLS for server-transcoded video. HLS is available when the server supports transcoding. Remote volume, track selection, live TV, and web playback are outside this receiver's scope. Leaving the channel removes the receiver from Connect when its registration expires.
