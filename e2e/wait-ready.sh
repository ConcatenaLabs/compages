# Shared by the leaf and issuer launchers. A failed probe must stop setup.
wait_ready() {
  local deadline=$((SECONDS + 120)) last
  until last=$("$@" 2>&1); do
    if (( SECONDS >= deadline )); then
      echo "timeout waiting for $* (last seen: ${last:-condition still false})" >&2
      return 1
    fi
    sleep 0.3
  done
}
