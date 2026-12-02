# Sourced by local.sh and preview.sh: free_port prints a TCP port nothing listens on, from `free-port` when that command
# is on the PATH, otherwise from the system, through Bun.
free_port() {
  if command -v free-port >/dev/null; then
    free-port
  else
    bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop();'
  fi
}
