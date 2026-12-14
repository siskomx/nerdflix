use std::{env, fs, io::Write, path::PathBuf, process::ExitCode};

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    let log = env::var_os("NERDFLIX_FIXTURE_OPTICAL_LOG").unwrap();
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
        .unwrap();
    writeln!(log, "{}", args.join("|")).unwrap();

    if args.iter().any(|arg| arg == "disc:9999") {
        println!("DRV:0,2,999,1,\"Fixture drive\",\"Fixture_Disc\",\"Q:\"");
    } else if args.iter().any(|arg| arg == "info") {
        for title in [4, 7, 8, 9] {
            println!("TINFO:{title},9,0,\"00:01:02\"");
            println!("TINFO:{title},11,0,\"345\"");
        }
    } else if let Some(operation) = args.iter().position(|arg| arg == "mkv") {
        let title = &args[operation + 2];
        let path = PathBuf::from(&args[operation + 3]).join("captured.mkv");
        fs::copy(env::var_os("NERDFLIX_FIXTURE_OPTICAL_VIDEO").unwrap(), path).unwrap();
        println!("PRGV:1,200,1000");
        if title == "9" {
            std::thread::sleep(std::time::Duration::from_secs(30));
        }
        if title == "8" {
            eprintln!("fixture read error");
            return ExitCode::FAILURE;
        }
    } else if args
        .windows(2)
        .any(|pair| pair[0] == "-R" && pair[1] == "1")
    {
        eprintln!("metadata unavailable in fixture");
        return ExitCode::FAILURE;
    } else {
        let album = PathBuf::from("Fixture Album");
        fs::create_dir(&album).unwrap();
        fs::copy(
            env::var_os("NERDFLIX_FIXTURE_OPTICAL_AUDIO").unwrap(),
            album.join("01 - Track.flac"),
        )
        .unwrap();
    }
    ExitCode::SUCCESS
}
