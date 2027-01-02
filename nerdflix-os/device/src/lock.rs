//! The lock screen. It asks labwc for a session lock (ext-session-lock), so even if this program dies the screen stays
//! covered until the right PIN. Everything is drawn here, because the on-screen keyboard cannot show above a lock.

use std::{
    fs::{self, OpenOptions},
    io::{Seek, SeekFrom, Write},
    os::fd::AsFd,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use ab_glyph::{Font, FontVec, PxScale, ScaleFont, point};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use wayland_client::{
    Connection, Dispatch, Proxy, QueueHandle, WEnum, delegate_noop,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{
        wl_buffer::{self, WlBuffer},
        wl_compositor::WlCompositor,
        wl_keyboard::{self, WlKeyboard},
        wl_output::WlOutput,
        wl_pointer::{self, WlPointer},
        wl_registry::{self, WlRegistry},
        wl_seat::{self, WlSeat},
        wl_shm::{self, WlShm},
        wl_shm_pool::WlShmPool,
        wl_surface::{self, WlSurface},
        wl_touch::{self, WlTouch},
    },
};
use wayland_protocols::ext::session_lock::v1::client::{
    ext_session_lock_manager_v1::ExtSessionLockManagerV1,
    ext_session_lock_surface_v1::{self, ExtSessionLockSurfaceV1},
    ext_session_lock_v1::{self, ExtSessionLockV1},
};

use crate::{
    pin,
    run::{Result, read, run},
};

/// Exists while the device should be locked, and holds the process number of the lock screen.
const MARK: &str = "/run/nerdflix-os-screen/locked";
const FONT: &str = "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf";
const KEYS: [&str; 12] = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0", "OK"];
const FORGOT: usize = 12;
const HOLD: Duration = Duration::from_secs(5);

fn running() -> bool {
    read(MARK).is_some_and(|id| {
        fs::read_to_string(format!("/proc/{id}/cmdline"))
            .is_ok_and(|line| line.contains("lock-screen"))
    })
}

/// Locks, when there is a PIN, and returns once the screen is covered.
pub fn lock() -> Result<()> {
    if !pin::is_set() || running() {
        return Ok(());
    }
    fs::write(MARK, "").map_err(|error| error.to_string())?;
    Command::new("/usr/bin/nerdflix-device")
        .arg("lock-screen")
        .stdin(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    for _ in 0..100 {
        if running() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err("the lock screen did not start".into())
}

/// Called by the session every two seconds: a lock screen that died comes back.
pub fn keep() {
    if Path::new(MARK).exists() && !running() {
        let _ = lock();
    }
}

struct View {
    output: WlOutput,
    surface: WlSurface,
    _role: ExtSessionLockSurfaceV1,
    size: (u32, u32),
    scale: i32,
}

struct App {
    compositor: WlCompositor,
    shm: WlShm,
    lock: ExtSessionLockV1,
    views: Vec<View>,
    font: Option<FontVec>,
    typed: String,
    note: String,
    pressed: Option<(usize, Instant)>,
    at: (f64, f64),
    on: Option<WlSurface>,
    dirty: bool,
    end: Option<Result<()>>,
}

pub fn screen() -> Result<()> {
    let text = |error: &dyn std::fmt::Display| error.to_string();
    let connection = Connection::connect_to_env().map_err(|error| text(&error))?;
    let (globals, mut queue) =
        registry_queue_init::<App>(&connection).map_err(|error| text(&error))?;
    let qh = queue.handle();
    let manager: ExtSessionLockManagerV1 =
        globals.bind(&qh, 1..=1, ()).map_err(|error| text(&error))?;
    let mut app = App {
        compositor: globals.bind(&qh, 4..=6, ()).map_err(|error| text(&error))?,
        shm: globals.bind(&qh, 1..=1, ()).map_err(|error| text(&error))?,
        lock: manager.lock(&qh, ()),
        views: Vec::new(),
        font: fs::read(FONT)
            .ok()
            .and_then(|bytes| FontVec::try_from_vec(bytes).ok()),
        typed: String::new(),
        note: String::new(),
        pressed: None,
        at: (0.0, 0.0),
        on: None,
        dirty: true,
        end: None,
    };
    let _seat: WlSeat = globals.bind(&qh, 1..=5, ()).map_err(|error| text(&error))?;
    for global in globals.contents().clone_list() {
        if global.interface == WlOutput::interface().name {
            let output = globals.registry().bind(global.name, 1, &qh, global.name);
            app.cover(output, &qh);
        }
    }
    let mut minute = String::new();
    while app.end.is_none() {
        queue
            .dispatch_pending(&mut app)
            .map_err(|error| text(&error))?;
        let now = clock().0 + &pin::wait().to_string();
        if now != minute {
            minute = now;
            app.dirty = true;
        }
        if app
            .pressed
            .is_some_and(|(key, since)| key == FORGOT && since.elapsed() > HOLD)
        {
            app.pressed = None;
            app.note = "Starting over…".into();
            thread::spawn(|| crate::control::admin("reset"));
        }
        if app.dirty {
            app.dirty = false;
            app.draw(&qh)?;
        }
        queue.flush().map_err(|error| text(&error))?;
        if let Some(guard) = queue.prepare_read() {
            let fd = guard.connection_fd();
            let mut fds = [PollFd::new(&fd, PollFlags::IN)];
            let half = Timespec {
                tv_sec: 0,
                tv_nsec: 500_000_000,
            };
            if poll(&mut fds, Some(&half)).is_ok_and(|ready| ready > 0) {
                guard.read().map_err(|error| text(&error))?;
            }
        }
    }
    let _ = queue.roundtrip(&mut app); // the unlock has to arrive before this program ends
    app.end.unwrap_or(Ok(()))
}

/// The time and the day, in the zone of the device.
fn clock() -> (String, String) {
    let text = run("date", &["+%H:%M\n%A, %-d %B"]).unwrap_or_default();
    let (time, day) = text.trim().split_once('\n').unwrap_or_default();
    (time.to_owned(), day.to_owned())
}

/// Where everything goes, in the units touches arrive in: middle and radius of each key.
struct Plan {
    unit: f32,
    keys: Vec<(f32, f32, f32)>,
    top: f32,
    middle: f32,
}

fn plan((width, height): (u32, u32)) -> Plan {
    let (width, height) = (width as f32, height as f32);
    let unit = (height / 800.0).min(width / 420.0);
    let (middle, top) = (width / 2.0, (height - 760.0 * unit) / 2.0);
    let mut keys: Vec<_> = (0..12)
        .map(|key| {
            (
                middle + ((key % 3) as f32 - 1.0) * 108.0 * unit,
                top + (330.0 + (key / 3) as f32 * 96.0) * unit,
                42.0 * unit,
            )
        })
        .collect();
    keys.push((middle, top + 722.0 * unit, 30.0 * unit));
    Plan {
        unit,
        keys,
        top,
        middle,
    }
}

fn key_at(size: (u32, u32), (x, y): (f64, f64)) -> Option<usize> {
    let plan = plan(size);
    plan.keys.iter().enumerate().position(|(key, (kx, ky, r))| {
        let (dx, dy) = ((x as f32 - kx).abs(), (y as f32 - ky).abs());
        let wide = if key == FORGOT { 4.0 } else { 1.15 };
        dx <= r * wide && dy <= r * 1.1
    })
}

struct Canvas {
    pixels: Vec<u8>,
    width: usize,
    height: usize,
}

impl Canvas {
    fn blend(&mut self, x: i32, y: i32, color: [u8; 3], cover: f32) {
        if x < 0 || y < 0 || x as usize >= self.width || y as usize >= self.height {
            return;
        }
        let at = (y as usize * self.width + x as usize) * 4;
        for (channel, value) in self.pixels[at..at + 3].iter_mut().zip(color.iter().rev()) {
            *channel = (f32::from(*channel) * (1.0 - cover) + f32::from(*value) * cover) as u8;
        }
    }

    fn circle(&mut self, (x, y): (f32, f32), radius: f32, color: [u8; 3], strength: f32) {
        for py in (y - radius) as i32 - 1..=(y + radius) as i32 + 1 {
            for px in (x - radius) as i32 - 1..=(x + radius) as i32 + 1 {
                let away = (px as f32 + 0.5 - x).hypot(py as f32 + 0.5 - y);
                let cover = (radius - away + 0.5).clamp(0.0, 1.0);
                if cover > 0.0 {
                    self.blend(px, py, color, cover * strength);
                }
            }
        }
    }

    /// One centred line.
    fn text(&mut self, font: &FontVec, text: &str, (x, y): (f32, f32), size: f32, color: [u8; 3]) {
        let scaled = font.as_scaled(PxScale::from(size));
        let width: f32 = text
            .chars()
            .map(|letter| scaled.h_advance(font.glyph_id(letter)))
            .sum();
        let (mut pen, base) = (x - width / 2.0, y + size * 0.27);
        for letter in text.chars() {
            let id = font.glyph_id(letter);
            let glyph = id.with_scale_and_position(size, point(pen, base));
            if let Some(outline) = font.outline_glyph(glyph) {
                let corner = outline.px_bounds().min;
                outline.draw(|dx, dy, cover| {
                    self.blend(
                        corner.x as i32 + dx as i32,
                        corner.y as i32 + dy as i32,
                        color,
                        cover.min(1.0),
                    );
                });
            }
            pen += scaled.h_advance(id);
        }
    }
}

impl App {
    fn cover(&mut self, output: WlOutput, qh: &QueueHandle<Self>) {
        let surface = self.compositor.create_surface(qh, ());
        let role = self
            .lock
            .get_lock_surface(&surface, &output, qh, surface.id().protocol_id());
        self.views.push(View {
            output,
            surface,
            _role: role,
            size: (0, 0),
            scale: 1,
        });
    }

    fn press(&mut self) {
        let Some(view) = self
            .views
            .iter()
            .find(|view| Some(&view.surface) == self.on.as_ref())
        else {
            return;
        };
        if let Some(key) = key_at(view.size, self.at) {
            self.pressed = Some((key, Instant::now()));
            self.dirty = true;
        }
    }

    fn release(&mut self) {
        let Some((key, _)) = self.pressed.take() else {
            return;
        };
        self.dirty = true;
        match key {
            FORGOT => {
                self.note = "To start over as a new device, hold for 5 seconds. Films stay.".into();
            }
            9 => self.back(),
            11 => self.enter(),
            _ => self.digit(KEYS[key]),
        }
    }

    fn digit(&mut self, digit: &str) {
        self.note.clear();
        if self.typed.len() < 8 {
            self.typed.push_str(digit);
        }
        self.dirty = true;
    }

    fn back(&mut self) {
        self.typed.pop();
        self.dirty = true;
    }

    fn enter(&mut self) {
        if self.typed.is_empty() {
            return;
        }
        match pin::check(&std::mem::take(&mut self.typed)) {
            Ok(()) => {
                let _ = fs::remove_file(MARK);
                self.lock.unlock_and_destroy();
                self.end = Some(Ok(()));
            }
            Err(error) => self.note = error,
        }
        self.dirty = true;
    }

    fn draw(&self, qh: &QueueHandle<Self>) -> Result<()> {
        let (time, day) = clock();
        for view in self.views.iter().filter(|view| view.size.0 > 0) {
            let scale = view.scale as f32;
            let (width, height) = (
                view.size.0 as usize * view.scale as usize,
                view.size.1 as usize * view.scale as usize,
            );
            let mut canvas = Canvas {
                pixels: vec![0; width * height * 4],
                width,
                height,
            };
            for (row, line) in canvas.pixels.chunks_exact_mut(width * 4).enumerate() {
                let fall = 1.0 - row as f32 / height as f32;
                let color = [18.0, 12.0, 10.0].map(|base| (base * (0.4 + fall)) as u8);
                for pixel in line.as_chunks_mut::<4>().0 {
                    pixel[..3].copy_from_slice(&color);
                }
            }
            let plan = plan(view.size);
            let (unit, top, middle) = (plan.unit * scale, plan.top * scale, plan.middle * scale);
            let (white, soft, red) = ([240, 242, 246], [160, 168, 180], [255, 66, 84]);
            let wait = pin::wait();
            let note = if wait > 0 {
                format!("Too many wrong PINs. Try again in {wait} seconds.")
            } else {
                self.note.clone()
            };
            let dots = self.typed.len().max(4);
            for dot in 0..dots {
                let x = middle + (dot as f32 - (dots - 1) as f32 / 2.0) * 28.0 * unit;
                let filled = dot < self.typed.len();
                canvas.circle(
                    (x, top + 222.0 * unit),
                    7.0 * unit,
                    if filled { red } else { white },
                    if filled { 1.0 } else { 0.2 },
                );
            }
            for (key, (x, y, r)) in plan.keys.iter().enumerate() {
                let (at, r) = ((x * scale, y * scale), r * scale);
                let down = self.pressed.is_some_and(|(pressed, _)| pressed == key);
                if key != FORGOT {
                    canvas.circle(at, r, white, if down { 0.3 } else { 0.09 });
                }
                let Some(font) = &self.font else { continue };
                match key {
                    FORGOT => canvas.text(
                        font,
                        if down {
                            "Keep holding to start over…"
                        } else {
                            "Forgot the PIN?"
                        },
                        at,
                        17.0 * unit,
                        if down { red } else { soft },
                    ),
                    // The font has no backspace sign, so draw a simple arrow.
                    9 => {
                        for step in 0..=20 {
                            let along = step as f32 / 20.0;
                            for (dx, dy) in [
                                (-12.0 + 24.0 * along, 0.0),
                                (-12.0 + 9.0 * along, 9.0 * along),
                                (-12.0 + 9.0 * along, -9.0 * along),
                            ] {
                                canvas.circle(
                                    (at.0 + dx * unit, at.1 + dy * unit),
                                    1.6 * unit,
                                    white,
                                    0.9,
                                );
                            }
                        }
                    }
                    11 => canvas.text(font, "OK", at, 22.0 * unit, white),
                    _ => canvas.text(font, KEYS[key], at, 32.0 * unit, white),
                }
            }
            if let Some(font) = &self.font {
                canvas.text(
                    font,
                    &time,
                    (middle, top + 70.0 * unit),
                    104.0 * unit,
                    white,
                );
                canvas.text(font, &day, (middle, top + 150.0 * unit), 21.0 * unit, soft);
                let say = if note.is_empty() {
                    "Enter your PIN"
                } else {
                    &note
                };
                let color = if note.is_empty() { soft } else { red };
                // Long sentences still have to fit on a narrow screen.
                let size = (18.0 * unit).min(width as f32 / say.len() as f32 * 1.8);
                canvas.text(font, say, (middle, top + 257.0 * unit), size, color);
            }
            self.show(view, &canvas, qh)?;
        }
        Ok(())
    }

    fn show(&self, view: &View, canvas: &Canvas, qh: &QueueHandle<Self>) -> Result<()> {
        let path = format!("/run/nerdflix-os-screen/lock-{}", std::process::id());
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .map_err(|error| error.to_string())?;
        let _ = fs::remove_file(&path); // only the open file is needed
        file.write_all(&canvas.pixels)
            .and_then(|()| file.seek(SeekFrom::Start(0)))
            .map_err(|error| error.to_string())?;
        let (width, height) = (canvas.width as i32, canvas.height as i32);
        let pool = self
            .shm
            .create_pool(file.as_fd(), canvas.pixels.len() as i32, qh, ());
        let buffer = pool.create_buffer(
            0,
            width,
            height,
            width * 4,
            wl_shm::Format::Xrgb8888,
            qh,
            (),
        );
        pool.destroy();
        view.surface.set_buffer_scale(view.scale);
        view.surface.attach(Some(&buffer), 0, 0);
        view.surface.damage_buffer(0, 0, width, height);
        view.surface.commit();
        Ok(())
    }
}

impl Dispatch<ExtSessionLockV1, ()> for App {
    fn event(
        app: &mut Self,
        _: &ExtSessionLockV1,
        event: ext_session_lock_v1::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            ext_session_lock_v1::Event::Locked => {
                let _ = fs::write(MARK, std::process::id().to_string());
            }
            ext_session_lock_v1::Event::Finished => {
                app.end = Some(Err("another lock screen is there".into()));
            }
            _ => {}
        }
    }
}

impl Dispatch<ExtSessionLockSurfaceV1, u32> for App {
    fn event(
        app: &mut Self,
        role: &ExtSessionLockSurfaceV1,
        event: ext_session_lock_surface_v1::Event,
        surface: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let ext_session_lock_surface_v1::Event::Configure {
            serial,
            width,
            height,
        } = event
        {
            role.ack_configure(serial);
            for view in &mut app.views {
                if view.surface.id().protocol_id() == *surface {
                    view.size = (width, height);
                }
            }
            app.dirty = true;
        }
    }
}

impl Dispatch<WlSurface, ()> for App {
    fn event(
        app: &mut Self,
        surface: &WlSurface,
        event: wl_surface::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_surface::Event::PreferredBufferScale { factor } = event {
            for view in &mut app.views {
                if view.surface == *surface {
                    view.scale = factor.max(1);
                }
            }
            app.dirty = true;
        }
    }
}

impl Dispatch<WlBuffer, ()> for App {
    fn event(
        _: &mut Self,
        buffer: &WlBuffer,
        event: wl_buffer::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if matches!(event, wl_buffer::Event::Release) {
            buffer.destroy();
        }
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for App {
    fn event(
        app: &mut Self,
        registry: &WlRegistry,
        event: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            // A TV plugged in while locked has to be covered too.
            wl_registry::Event::Global {
                name, interface, ..
            } if interface == WlOutput::interface().name => {
                let output = registry.bind(name, 1, qh, name);
                app.cover(output, qh);
            }
            wl_registry::Event::GlobalRemove { name } => {
                app.views
                    .retain(|view| view.output.data::<u32>() != Some(&name));
            }
            _ => {}
        }
    }
}

impl Dispatch<WlSeat, ()> for App {
    fn event(
        _: &mut Self,
        seat: &WlSeat,
        event: wl_seat::Event,
        (): &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let wl_seat::Event::Capabilities {
            capabilities: WEnum::Value(has),
        } = event
        {
            if has.contains(wl_seat::Capability::Touch) {
                seat.get_touch(qh, ());
            }
            if has.contains(wl_seat::Capability::Pointer) {
                seat.get_pointer(qh, ());
            }
            if has.contains(wl_seat::Capability::Keyboard) {
                seat.get_keyboard(qh, ());
            }
        }
    }
}

impl Dispatch<WlTouch, ()> for App {
    fn event(
        app: &mut Self,
        _: &WlTouch,
        event: wl_touch::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            wl_touch::Event::Down { surface, x, y, .. } => {
                (app.on, app.at) = (Some(surface), (x, y));
                app.press();
            }
            wl_touch::Event::Up { .. } => app.release(),
            wl_touch::Event::Cancel => {
                app.pressed = None;
                app.dirty = true;
            }
            _ => {}
        }
    }
}

impl Dispatch<WlPointer, ()> for App {
    fn event(
        app: &mut Self,
        _: &WlPointer,
        event: wl_pointer::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            wl_pointer::Event::Enter {
                surface,
                surface_x,
                surface_y,
                ..
            } => (app.on, app.at) = (Some(surface), (surface_x, surface_y)),
            wl_pointer::Event::Motion {
                surface_x,
                surface_y,
                ..
            } => app.at = (surface_x, surface_y),
            wl_pointer::Event::Button {
                state: WEnum::Value(state),
                ..
            } => {
                if state == wl_pointer::ButtonState::Pressed {
                    app.press();
                } else {
                    app.release();
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<WlKeyboard, ()> for App {
    fn event(
        app: &mut Self,
        _: &WlKeyboard,
        event: wl_keyboard::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let wl_keyboard::Event::Key {
            key,
            state: WEnum::Value(wl_keyboard::KeyState::Pressed),
            ..
        } = event
        else {
            return;
        };
        // Places on the keyboard rather than letters, so the digits work with every layout.
        const PAD: [(u32, &str); 10] = [
            (82, "0"),
            (79, "1"),
            (80, "2"),
            (81, "3"),
            (75, "4"),
            (76, "5"),
            (77, "6"),
            (71, "7"),
            (72, "8"),
            (73, "9"),
        ];
        match key {
            2..=10 => app.digit(KEYS[key as usize - 2]),
            11 => app.digit("0"),
            14 => app.back(),
            28 | 96 => app.enter(),
            _ => {
                if let Some((_, digit)) = PAD.iter().find(|(code, _)| *code == key) {
                    app.digit(digit);
                }
            }
        }
    }
}

impl Dispatch<WlOutput, u32> for App {
    fn event(
        _: &mut Self,
        _: &WlOutput,
        _: wayland_client::protocol::wl_output::Event,
        _: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

delegate_noop!(App: ignore WlCompositor);
delegate_noop!(App: ignore WlShm);
delegate_noop!(App: ignore WlShmPool);
delegate_noop!(App: ignore ExtSessionLockManagerV1);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_key_can_be_hit_on_every_screen() {
        for size in [
            (1280, 800),
            (800, 1280),
            (1024, 600),
            (1366, 768),
            (640, 400),
        ] {
            let plan = plan(size);
            for (key, (x, y, r)) in plan.keys.iter().enumerate() {
                assert_eq!(key_at(size, (f64::from(*x), f64::from(*y))), Some(key));
                assert!(*x - r > 0.0 && *y - r >= 0.0 && *y + r * 0.5 <= size.1 as f32);
            }
        }
    }
}
