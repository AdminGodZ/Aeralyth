# shellcheck shell=bash
# Shared by the migration and start scripts of the production image, which set
# project_root first.
# shellcheck disable=SC2154

# Variables every program may see. None of them holds a secret.
common_variables="PATH HOME TMPDIR LANG LC_ALL LC_CTYPE TZ"
# What working on the database as its owner takes.
owner_variables="DATABASE_URL PG* AERALYTH_API_DATABASE_URL AERALYTH_BOOTSTRAP_ADMIN_PASSWORD"

# Whether a variable name matches one of the patterns.
is_listed() {
  local name="$1" pattern
  shift
  for pattern in "$@"; do
    # shellcheck disable=SC2053
    [[ "${name}" == ${pattern} ]] && return 0
  done
  return 1
}

# Replaces the current shell with a command that runs as `user`, without
# capabilities or a way to gain any, and sees only the variables whose names
# match `allowed`. The others are dropped by name, so that no value appears in
# an argument list.
exec_as() {
  local user="$1" allowed="$2" entry name
  shift 2
  local home="/var/lib/aeralyth/${user}"
  local command=(env)
  local patterns
  read -r -d '' -a patterns <<<"${common_variables} ${allowed}" || true
  while IFS= read -r -d '' entry; do
    name="${entry%%=*}"
    is_listed "${name}" "${patterns[@]}" || command+=("--unset=${name}")
  done < <(env -0)
  if [[ "$(id -u)" -eq 0 ]]; then
    command+=("HOME=${home}" "TMPDIR=${home}/tmp" setpriv
      "--reuid=${user}" "--regid=${user}" --clear-groups
      --no-new-privs "--inh-caps=-all${kept_capability:-}"
      "--ambient-caps=-all${kept_capability:-}" "--bounding-set=-all${kept_capability:-}")
  fi
  exec "${command[@]}" "$@"
}

# Sets the PG* variables psql reads and the api_* variables that describe the
# API's own database role.
load_database_connection() {
  local entries entry
  mapfile -d '' -t entries < <(
    exec_as aeralyth "${owner_variables}" node "${project_root}/scripts/database-connection.mjs"
  )
  wait "$!" || return 1
  for entry in "${entries[@]}"; do
    export "${entry?}"
  done
}
