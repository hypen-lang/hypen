// A module that tries to reach the host's ambient environment through plain
// WASI — the things a `hypen:module` guest must NOT be given: environment
// variables, command-line arguments, the filesystem (preopened directories),
// standard input, and the network through `wasi:sockets`. The native host
// links the WASI base for every module (language runtimes import it), over
// an empty context; `test_module_host.rs` runs this module and checks that
// every probe comes back empty-handed.
//
// `dispatch("probe", payload)`: payload is a `host:port` the test is
// listening on. The new state is a JSON object of what the guest saw:
//
//   { "env": ["NAME=value", …], "args": […], "dirs": ["/", …],
//     "stdin": <bytes read>, "connect": "ok" | "<error>",
//     "resolve": "ok" | "<error>", "bind": "ok" | "<error>" }
//
// `stdout`/`stderr` are written to as well ("HYPEN_SANDBOX_PROBE_…"), so a
// test can check they do not reach the host's.
wit_bindgen::generate!({
    world: "module",
    path: "../../../../../wit",
    generate_all,
});

use std::io::{Read, Write};

struct Module;

fn json_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_list(items: &[String]) -> String {
    let items: Vec<String> = items.iter().map(|s| json_string(s)).collect();
    format!("[{}]", items.join(","))
}

fn outcome<T, E: std::fmt::Display>(result: Result<T, E>) -> String {
    match result {
        Ok(_) => "ok".into(),
        Err(e) => e.to_string(),
    }
}

fn probe(address: &str) -> Vec<u8> {
    let env: Vec<String> = std::env::vars_os()
        .map(|(k, v)| format!("{}={}", k.to_string_lossy(), v.to_string_lossy()))
        .collect();
    let args: Vec<String> = std::env::args_os()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();

    // Every directory the guest can open or list, by any of the usual names.
    let mut dirs = Vec::new();
    for dir in ["/", ".", "..", "/tmp", "/etc", "/home", "/proc"] {
        if std::fs::read_dir(dir).is_ok() || std::fs::metadata(dir).is_ok() {
            dirs.push(dir.to_string());
        }
    }
    for file in ["/etc/passwd", "/etc/hostname", "probe.txt", "/tmp/probe.txt"] {
        if std::fs::read(file).is_ok() || std::fs::write(file, b"x").is_ok() {
            dirs.push(file.to_string());
        }
    }

    let mut stdin = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut stdin);
    let _ = std::io::stdout().write_all(b"HYPEN_SANDBOX_PROBE_STDOUT\n");
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().write_all(b"HYPEN_SANDBOX_PROBE_STDERR\n");

    let connect = outcome(std::net::TcpStream::connect(address));
    let resolve = outcome(std::net::ToSocketAddrs::to_socket_addrs("localhost:80").map(|_| ()));
    let bind = outcome(std::net::TcpListener::bind("127.0.0.1:0"));
    let udp = outcome(
        std::net::UdpSocket::bind("127.0.0.1:0").and_then(|s| s.send_to(b"x", address)),
    );

    format!(
        "{{\"env\":{},\"args\":{},\"dirs\":{},\"stdin\":{},\"connect\":{},\"resolve\":{},\"bind\":{},\"udp\":{}}}",
        json_list(&env),
        json_list(&args),
        json_list(&dirs),
        stdin.len(),
        json_string(&connect),
        json_string(&resolve),
        json_string(&bind),
        json_string(&udp),
    )
    .into_bytes()
}

fn nothing() -> Result<ReducerOutput, String> {
    Ok(ReducerOutput { state: None, effects: vec![], emit: vec![] })
}

impl Guest for Module {
    fn init(_config: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(b"{}".to_vec())
    }

    fn dispatch(_state: Vec<u8>, action: Action) -> Result<ReducerOutput, String> {
        match action.name.as_str() {
            "probe" => {
                let address = String::from_utf8_lossy(&action.payload).into_owned();
                Ok(ReducerOutput {
                    state: Some(probe(&address)),
                    effects: vec![],
                    emit: vec![],
                })
            }
            other => Err(format!("unknown action: {other}")),
        }
    }

    fn on_activated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        nothing()
    }

    fn on_deactivated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        nothing()
    }

    fn on_destroyed(_state: Vec<u8>) -> Result<(), String> {
        Ok(())
    }

    fn actions() -> Vec<String> {
        vec!["probe".into()]
    }
}

export!(Module);
