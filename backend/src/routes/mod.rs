#[cfg(test)]
mod account_tests;
mod admin;
#[cfg(test)]
mod admission_contention_tests;
mod auth;
mod avatar;
mod conditional;
pub(crate) mod events;
mod files;
mod health;
mod invitations;
mod local_file_stream;
mod metrics;
mod pagination;
mod profile;
mod session_bootstrap;
mod sessions;
mod share_links;
pub(crate) mod tree_jobs;
mod tree_walk;
mod upload_reservations;
mod vault;

use actix_web::web;

pub(crate) use auth::client_network;

/// A dashboard snapshot route: its response carries the realtime cursor read
/// before the snapshot, so the web server needn't wait for bootstrap first.
fn snapshot(route: actix_web::Route) -> actix_web::Route {
    route.wrap(actix_web::middleware::from_fn(
        session_bootstrap::stamp_realtime_cursor,
    ))
}

pub fn configure(config: &mut web::ServiceConfig) {
    config
        .route("/health", web::get().to(health::live))
        .route("/health/live", web::get().to(health::live))
        .route("/health/ready", web::get().to(health::ready))
        .route("/metrics", web::get().to(metrics::metrics))
        .service(
            web::scope("/api")
                .route("/events", web::get().to(events::events))
                .route("/events/sync", web::get().to(events::sync))
                .route("/health", web::get().to(health::live))
                .route("/health/live", web::get().to(health::live))
                .route("/health/ready", web::get().to(health::ready))
                .route("/metrics", web::get().to(metrics::metrics))
                .service(
                    web::scope("/auth")
                        .route("/info", web::get().to(auth::info))
                        .route("/bootstrap", web::get().to(session_bootstrap::bootstrap))
                        .route("/login", web::post().to(auth::login))
                        .route("/login-json", web::post().to(auth::login_json))
                        .route(
                            "/enroll-one-password",
                            web::post().to(auth::enroll_one_password),
                        )
                        .route("/logout", web::post().to(auth::logout))
                        .route("/csrf", web::get().to(auth::csrf))
                        .route("/me", web::get().to(auth::me))
                        .route("/sessions", web::get().to(sessions::list))
                        .route("/sessions/end-others", web::post().to(sessions::end_others))
                        .route("/sessions/{id}", web::delete().to(sessions::end)),
                )
                .service(
                    web::scope("/profile")
                        .route("", web::post().to(profile::update))
                        .route("/password", web::post().to(profile::change_password))
                        .route("/avatar", web::get().to(profile::avatar)),
                )
                .service(
                    web::scope("/admin")
                        .route("/me", web::get().to(admin::me))
                        .route("/users", snapshot(web::get().to(admin::users)))
                        .route("/storage", snapshot(web::get().to(files::storage_overview)))
                        .route(
                            "/users/one-password",
                            web::post().to(admin::create_one_password_user),
                        )
                        .route("/users/{id}", web::post().to(admin::update_user))
                        .route("/users/{id}/avatar", web::get().to(admin::user_avatar))
                        .route("/users/{id}/delete", web::post().to(admin::delete_user))
                        .route("/invitations", web::post().to(admin::create_invitation))
                        .route(
                            "/invitations/{id}/rotate",
                            web::post().to(admin::rotate_invitation),
                        )
                        .route(
                            "/invitations/{id}/revoke",
                            web::post().to(admin::revoke_invitation),
                        )
                        .route("/users/{id}/role", web::post().to(admin::update_user_role))
                        .route(
                            "/users/{id}/status",
                            web::post().to(admin::update_user_status),
                        ),
                )
                .route("/invitations/details", web::post().to(invitations::details))
                .route(
                    "/invitations/accept-one-password",
                    web::post().to(invitations::accept_one_password),
                )
                .route(
                    "/invitations/{token}/accept-one-password",
                    web::post().to(invitations::accept_one_password_by_address),
                )
                .service(
                    web::scope("/share-links")
                        .wrap(actix_web::middleware::from_fn(share_links::migration_only))
                        .route("", web::get().to(share_links::list_owned))
                        .route("", web::post().to(share_links::create))
                        .route("/{id}/rotate", web::post().to(share_links::rotate))
                        .route("/{id}", web::delete().to(share_links::revoke))
                        .route("/access/{token}", web::get().to(share_links::access))
                        .route(
                            "/access/{token}/files/{file_id}/download",
                            web::get().to(share_links::download),
                        ),
                )
                .route("/vault-links/{share_id}", web::get().to(vault::link_root))
                .route(
                    "/vault-links/{share_id}/folders/{folder_id}/children",
                    web::get().to(vault::link_children),
                )
                .route(
                    "/vault-links/{share_id}/nodes/{node_id}/download-plan",
                    web::get().to(vault::link_download_plan),
                )
                .route("/files/summary", web::get().to(files::summary))
                .route("/files/operations", web::post().to(files::mutate_batch))
                .route("/files/operations/{id}", web::get().to(tree_jobs::status))
                .route("/files", snapshot(web::get().to(files::list_files)))
                .route(
                    "/files/folder-manifests",
                    web::post().to(files::create_folder_manifest),
                )
                .route("/files/uploads", web::post().to(files::init_upload))
                .route(
                    "/files/uploads/{id}/content",
                    web::put().to(files::upload_content),
                )
                .route(
                    "/files/uploads/{id}/content-url",
                    web::post().to(files::presign_upload_content),
                )
                .route(
                    "/files/uploads/{id}/parts/{part_number}",
                    web::post().to(files::presign_upload_part),
                )
                .route(
                    "/files/uploads/{id}/parts",
                    web::post().to(files::presign_upload_parts),
                )
                .route(
                    "/files/uploads/{id}/complete",
                    web::post().to(files::complete_upload),
                )
                .route(
                    "/files/uploads/{id}/status",
                    web::get().to(files::upload_status),
                )
                .route("/files/uploads/{id}", web::delete().to(files::abort_upload))
                .route(
                    "/files/{id}/archive-manifest",
                    web::get().to(files::folder_archive_manifest),
                )
                .route("/files/{id}/download", web::get().to(files::download))
                .route("/files/{id}/share", web::post().to(files::share))
                .route("/files/{id}/unshare", web::post().to(files::unshare))
                .route("/files/{id}/trash", web::post().to(files::trash))
                .route("/files/{id}/restore", web::post().to(files::restore))
                .route(
                    "/files/{id}/favorite",
                    web::post().to(files::toggle_favorite),
                )
                .route("/files/{id}/delete", web::post().to(files::delete))
                .route("/files/{id}/rename", web::post().to(files::rename))
                .route("/storage", web::get().to(files::storage))
                .service(
                    web::scope("/vault")
                        .route("", web::get().to(vault::status))
                        .route("/setup", web::post().to(vault::setup))
                        .route("/unlock-material", web::get().to(vault::unlock_material))
                        .route("/account-state", web::get().to(vault::account_state))
                        .route("/rewrap", web::post().to(vault::rewrap))
                        .route("/rewrap-password", web::post().to(vault::rewrap_password))
                        .route(
                            "/change-one-password",
                            web::post().to(vault::change_one_password),
                        )
                        .route("/migrations/claim", web::post().to(vault::claim_migration))
                        .route("/identities/{username}", web::get().to(vault::identity))
                        .route(
                            "/identities/{user_id}/trust",
                            web::post().to(vault::trust_identity),
                        )
                        .route("/uploads", web::post().to(vault::init_upload))
                        .route(
                            "/uploads/{id}/content-url",
                            web::post().to(vault::presign_content),
                        )
                        .route(
                            "/uploads/{id}/parts/{part_number}",
                            web::post().to(vault::presign_part),
                        )
                        .route("/uploads/{id}/parts", web::post().to(vault::presign_parts))
                        .route(
                            "/uploads/{id}/publish",
                            web::post().to(vault::publish_upload),
                        )
                        .route(
                            "/folders/batch",
                            web::post().to(vault::publish_folders_batch),
                        )
                        .route(
                            "/uploads/inline",
                            web::post().to(vault::publish_inline_uploads),
                        )
                        .route("/uploads/{id}", web::delete().to(vault::abort_upload))
                        .route(
                            "/nodes/metadata-plans",
                            web::post().to(vault::metadata_plans),
                        )
                        .route("/nodes/{id}/records", web::post().to(vault::publish_record))
                        .route("/nodes/{id}/move", web::post().to(vault::move_node))
                        .route(
                            "/nodes/download-plans",
                            web::post().to(vault::download_plans),
                        )
                        .route(
                            "/nodes/{id}/download-plan",
                            web::get().to(vault::download_plan),
                        )
                        .route("/nodes/{id}/share-plan", web::get().to(vault::share_plan))
                        .route(
                            "/nodes/{id}/share-contexts",
                            web::get().to(vault::share_contexts),
                        )
                        .route("/share-sync-jobs", web::get().to(vault::share_sync_jobs))
                        .route(
                            "/share-sync-jobs/{id}",
                            web::post().to(vault::publish_share_directory),
                        )
                        .route(
                            "/share-keys/unbound",
                            web::get().to(vault::unbound_share_keys),
                        )
                        .route(
                            "/share-keys/{id}/bind",
                            web::post().to(vault::bind_share_key),
                        )
                        .route("/share-links", web::get().to(vault::list_share_links))
                        .route("/share-links", web::post().to(vault::create_share_link))
                        .route(
                            "/share-links/{id}",
                            web::post().to(vault::update_share_link),
                        )
                        .route(
                            "/share-links/{id}",
                            web::delete().to(vault::revoke_share_link),
                        )
                        .route("/shares", web::get().to(vault::list_shares))
                        .route("/shares", web::post().to(vault::create_share))
                        .route(
                            "/shares/{id}/epochs",
                            web::post().to(vault::begin_epoch_rotation),
                        )
                        .route(
                            "/shares/{id}/epochs/pending",
                            web::get().to(vault::pending_epoch_rotation),
                        )
                        .route(
                            "/shares/{id}/epochs/{epoch}/publish",
                            web::post().to(vault::publish_epoch_rotation),
                        )
                        .route(
                            "/shares/{id}/epochs/{epoch}/abort",
                            web::post().to(vault::abort_epoch_rotation),
                        ),
                ),
        );
}

#[cfg(test)]
mod snapshot_route_tests {
    #[test]
    fn dashboard_snapshot_reads_report_their_replay_cursor() {
        let compact = |text: &str| {
            text.chars()
                .filter(|character| !character.is_whitespace() && *character != ',')
                .collect::<String>()
        };
        let source = include_str!("mod.rs");
        let configure = source
            .split_once("pub fn configure(")
            .and_then(|(_, tail)| tail.split_once("mod snapshot_route_tests"))
            .map(|(configure, _)| configure)
            .expect("route configuration source should remain inspectable");
        let production = compact(configure);
        for route in [
            r#".route("/users", snapshot(web::get().to(admin::users)))"#,
            r#".route("/storage", snapshot(web::get().to(files::storage_overview)))"#,
            r#".route("/files", snapshot(web::get().to(files::list_files)))"#,
        ] {
            assert!(
                production.contains(&compact(route)),
                "the web server requests {route} alongside bootstrap"
            );
        }
    }
}

#[cfg(test)]
mod hierarchy_query_tests {
    #[test]
    fn every_route_recursive_query_is_cycle_and_depth_bounded() {
        for (name, source) in [
            ("files", include_str!("files.rs")),
            ("share_links", include_str!("share_links.rs")),
            ("vault", include_str!("vault.rs")),
            ("vault_move", include_str!("vault_move.rs")),
            ("vault_links", include_str!("vault_links.rs")),
        ] {
            let production_source = source.split("#[cfg(test)]").next().unwrap_or(source);
            let mut remainder = production_source;
            while let Some((_, after_marker)) = remainder.split_once("WITH RECURSIVE") {
                let boundary = after_marker
                    .find("WITH RECURSIVE")
                    .unwrap_or(after_marker.len());
                let query = &after_marker[..boundary];
                assert!(
                    query.contains("visited_ids"),
                    "{name} has a recursive query without visited-path protection"
                );
                assert!(
                    query.contains("depth < 100"),
                    "{name} has a recursive query without the depth limit"
                );
                remainder = &after_marker[boundary..];
            }
        }
    }
}
