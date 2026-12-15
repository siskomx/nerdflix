sub init()
    m.registry = CreateObject("roRegistrySection", "receiver")
    m.origin = m.registry.Read("server")
    m.token = m.registry.Read("token")
    m.key = CreateObject("roDeviceInfo").GetRandomUUID().Replace("-", "")
    m.status = m.top.FindNode("statusText")
    m.player = m.top.FindNode("player")
    m.player.ObserveField("state", "onPlayerState")
    m.timer = m.top.FindNode("pollTimer")
    m.timer.ObserveField("fire", "tick")
    m.timer.control = "start"
    m.request = invalid
    m.pair = invalid
    m.ack = invalid
    m.media = invalid
    m.sid = ""
    m.cleanup = []
    m.generation = 0
    m.playFailed = false
    m.top.SetFocus(true)
    m.status.text = "Enter the Nerdflix server address to pair this Roku."
    tick()
end sub

sub tick()
    if m.request <> invalid then return
    if m.cleanup.Count() > 0
        stale = m.cleanup.Shift()
        sendRequest("cleanup", "/api/hls/" + stale.sid, {}, stale.origin, stale.token, "DELETE")
    else if m.top.dialog <> invalid or m.origin = ""
        return
    else if m.token <> ""
        payload = { key: m.key, name: "Nerdflix Roku", kind: "roku", capabilities: ["play", "controls", "library"], state: playerStatus() }
        if m.ack <> invalid then payload.ack = m.ack
        sendRequest("connect", "/api/connect/poll", payload, m.origin, m.token)
    else if m.pair <> invalid
        sendRequest("pairPoll", "/api/pair/poll", m.pair, m.origin, "")
    end if
end sub

sub sendRequest(purpose as String, path as String, body as Object, origin as String, token as String, method = "POST" as String)
    m.purpose = purpose
    m.request = CreateObject("roSGNode", "ApiRequest")
    m.request.request = { url: origin + path, token: token, body: body, method: method }
    m.request.ObserveField("response", "onResponse")
    m.request.control = "run"
end sub

sub onResponse(event as Object)
    result = event.GetData()
    body = result.body
    purpose = m.purpose
    m.request.UnobserveField("response")
    m.request = invalid
    if purpose = "cleanup" then return
    if purpose = "playback"
        finishPlayback(result)
        return
    end if
    if result.code = 401 or result.code = 403
        if purpose = "connect"
            stopPlayback()
            m.token = ""
            m.registry.Delete("token")
            m.registry.Flush()
            m.status.text = "Pair this Roku with an adult Nerdflix profile. Press OK to start."
            return
        end if
    end if
    if result.code <> 200 or Type(body) <> "roAssociativeArray"
        if purpose = "connect"
            m.status.text = "Cannot register with the Nerdflix server. Check the address and server version."
        else if purpose = "pairStart"
            m.status.text = "Could not start pairing. Press OK to check the server address and retry."
        else if purpose = "pairPoll"
            m.status.text = "Pairing code: " + m.pair.code + Chr(10) + "Waiting for the Nerdflix server to respond."
        end if
        return
    end if
    if purpose = "pairStart"
        m.pair = { "code": body.code, "pollSecret": body.pollSecret }
        m.status.text = "Pairing code: " + body.code + Chr(10) + "Approve it from the adult Nerdflix profile you will cast from."
    else if purpose = "pairPoll"
        if body.status = "approved"
            m.token = body.token
            m.pair = invalid
            m.registry.Write("token", m.token)
            m.registry.Flush()
            tick()
        else if body.status = "expired"
            m.pair = invalid
            m.status.text = "Pairing code expired. Press OK to try again."
        else
            m.status.text = "Pairing code: " + m.pair.code + Chr(10) + "Approve it from the adult Nerdflix profile you will cast from."
        end if
    else if purpose = "connect"
        m.ack = invalid
        if m.media = invalid and not m.playFailed then m.status.text = "Ready. Select Nerdflix Roku from Nerdflix on another device."
        if body.command <> invalid then receiveCommand(body.command)
    end if
end sub

sub showSetup()
    if m.request <> invalid or m.top.dialog <> invalid then return
    dialog = CreateObject("roSGNode", "KeyboardDialog")
    dialog.title = "Nerdflix server address"
    dialog.text = m.origin
    dialog.buttons = ["Connect", "Cancel"]
    dialog.ObserveField("buttonSelected", "onSetupButton")
    dialog.ObserveField("wasClosed", "onSetupClosed")
    m.top.dialog = dialog
end sub

sub onSetupClosed()
    m.top.dialog = invalid
    m.top.SetFocus(true)
end sub

sub onSetupButton(event as Object)
    dialog = m.top.dialog
    address = dialog.text.Trim()
    dialog.close = true
    if event.GetData() <> 0 then return
    re = CreateObject("roRegex", "^https?://([a-z0-9.-]+|\\[[0-9a-f:]+\\])(:[0-9]{1,5})?/?$", "i")
    if not re.IsMatch(address)
        m.status.text = "Enter an http:// or https:// address with optional port."
        return
    end if
    if Right(address, 1) = "/" then address = Left(address, Len(address) - 1)
    if address <> m.origin
        stopPlayback()
        m.origin = address
        m.pair = invalid
        m.ack = invalid
        m.playFailed = false
        m.token = ""
        m.registry.Delete("token")
        m.registry.Write("server", address)
        m.registry.Flush()
    end if
    if m.token = ""
        m.status.text = "Requesting pairing code..."
        sendRequest("pairStart", "/api/pair/start", { name: "Nerdflix Roku" }, m.origin, "")
    end if
end sub

function playerStatus() as Object
    if m.media = invalid then return {}
    at = playerPosition()
    return { media: { kind: "media", id: m.media.id, start: at }, position: at, duration: m.duration, paused: m.player.state = "paused" }
end function

function playerPosition() as Double
    elapsed = m.player.position
    if elapsed = invalid or elapsed < 0 then return m.offset
    return m.offset + elapsed
end function

sub receiveCommand(command as Object)
    ok = false
    if command.action = "play"
        if command.media <> invalid and command.media.kind = "media"
            loadMedia(command.media, command.media.start, command.id, false)
            return
        end if
    else if command.action = "stop"
        stopPlayback()
        ok = true
    else if m.media <> invalid
        if command.action = "pause"
            m.pauseOnStart = m.player.state <> "playing" and m.player.state <> "paused"
            if m.player.state = "playing" then m.player.control = "pause"
            ok = true
        else if command.action = "resume"
            m.pauseOnStart = false
            if m.player.state = "paused" then m.player.control = "resume"
            ok = true
        else if command.action = "seek" and (m.player.state = "playing" or m.player.state = "paused")
            if m.sid <> ""
                loadMedia(m.media, command.value, command.id, m.player.state = "paused")
                return
            end if
            m.player.seek = command.value
            ok = true
        end if
    end if
    m.ack = { id: command.id, ok: ok }
end sub

sub loadMedia(media as Object, position as Double, commandId as String, pauseOnStart as Boolean)
    m.next = { media: media, position: position, id: commandId, generation: m.generation, paused: pauseOnStart }
    body = { cast: true, start: position, caps: { containers: ["mp4"], video: ["h264"], audio: ["aac"] } }
    if Left(m.origin, 8) = "https://" then body["castBase"] = m.origin
    sendRequest("playback", "/api/media/" + media.id.ToStr() + "/playback", body, m.origin, m.token)
end sub

sub finishPlayback(result as Object)
    pending = m.next
    m.next = invalid
    body = result.body
    if result.code <> 200 or Type(body) <> "roAssociativeArray"
        if pending.id <> "" then m.ack = { id: pending.id, ok: false }
        if m.media = invalid then showPlaybackFailure()
        return
    end if
    if pending.generation <> m.generation
        if body.sid <> invalid then queueCleanup(body.sid)
        if pending.id <> "" then m.ack = { id: pending.id, ok: false }
        return
    end if
    stopPlayback()
    content = CreateObject("roSGNode", "ContentNode")
    content.url = body.url
    content.streamFormat = "mp4"
    m.offset = 0
    m.directSeek = pending.position
    if body.mode = "hls"
        content.streamFormat = "hls"
        m.sid = body.sid
        m.offset = body.start
        m.directSeek = 0
    end if
    m.duration = body.duration
    m.media = pending.media
    m.pauseOnStart = pending.paused
    m.playFailed = false
    m.player.content = content
    m.player.visible = true
    m.player.control = "play"
    if pending.id <> "" then m.ack = { id: pending.id, ok: true }
end sub

sub queueCleanup(sid as String)
    m.cleanup.Push({ sid: sid, origin: m.origin, token: m.token })
end sub

sub stopPlayback()
    m.generation = m.generation + 1
    if m.sid <> "" then queueCleanup(m.sid)
    m.sid = ""
    m.media = invalid
    m.player.control = "stop"
    m.player.visible = false
    m.player.content = invalid
end sub

sub showPlaybackFailure()
    m.playFailed = true
    m.status.text = "Playback failed. Try another Nerdflix video or check the server."
end sub

sub onPlayerState(event as Object)
    if m.media = invalid then return
    state = event.GetData()
    if state = "playing"
        if m.directSeek > 0
            m.player.seek = m.directSeek
            m.directSeek = 0
        end if
        if m.pauseOnStart
            m.pauseOnStart = false
            m.player.control = "pause"
        end if
    else if state = "error" or state = "finished"
        stopPlayback()
        if state = "error" then showPlaybackFailure()
    end if
end sub

function onKeyEvent(key as String, press as Boolean) as Boolean
    if not press then return false
    if m.media <> invalid
        if key = "back"
            stopPlayback()
            return true
        else if key = "play" or key = "OK"
            if m.player.state = "paused"
                m.player.control = "resume"
            else if m.player.state = "playing"
                m.player.control = "pause"
            end if
            return true
        else if key = "left" or key = "right" or key = "rewind" or key = "fastforward"
            if m.player.state = "playing" or m.player.state = "paused"
                delta = 15
                if key = "left" or key = "rewind" then delta = -15
                position = playerPosition() + delta
                if position < 0 then position = 0
                if m.sid = ""
                    m.player.seek = position
                else if m.request = invalid
                    loadMedia(m.media, position, "", m.player.state = "paused")
                end if
            end if
            return true
        end if
    else if key = "OK" or key = "options"
        showSetup()
        return true
    end if
    return false
end function
