# Device Gateway isolation repair candidate

These tools build an offline repair candidate from three exact, locally held helper sources. They do not install, start, restart, register, query, or control a Gateway or door. Generated helpers contain deployment-specific values and must remain outside this public repository.

Build with the command below, replacing both path tokens with absolute local paths. The baseline directory must contain exactly `manage-registration.py`, `supervise-admin.py` and `prepare-admin.py`, matching the builder's pinned hashes. The output's parent must already exist; the output directory itself must be new and outside the baseline and this public worktree. Existing directories, aliases, symlinks and reparse points are rejected.

```text
python -B tools/device-gateway-isolation/build_candidate.py --baseline-dir BASELINE_ABSOLUTE_PATH --output-dir NEW_OUTPUT_ABSOLUTE_PATH
```

The builder patches the supervisor first, then updates only the registration manager's current supervisor hash reference. Historical hash references are preserved, and `prepare-admin.py` remains byte-for-byte unchanged. It emits three candidate sources, `manifest.json` and a `diffs/` directory. Neither private input nor candidate source is executed. A failed partial output is retained and cannot be reused or overwritten; choose another new directory after reviewing the failure. The manifest is a build record, not an installation manifest or an update to an existing registry.

The rootfs repair explicitly creates the full expected backing tree before staging and records typed filesystem identities in a new v2 registration record. Running checks compare that record. Closing a cycle does not depend on the rootfs remaining healthy or the access window remaining active. This does not identify who created the historical unexpected nodes.

The log safeguard checks bounded filesystem metadata before startup and during the existing supervisor loop. Its provisional soft limits are 8 MiB per file, 32 MiB in total, 128 entries and directory depth 5. It includes the four captured output files and native `app/logs`. The 16 MiB hard limit and no automatic restart policy remain. Reaching a budget, or being unable to verify it, produces a distinct failure and enters the existing cleanup path. It neither rotates nor truncates logs. A burst between samples can still reach the hard limit; vendor-supported rotation and sustained operation remain unverified.

Run the portable checks from the repository root:

```text
python -B -m unittest discover -s tests -p "test_rootfs*.py" -v
python -B -m unittest discover -s tests -p "test_log_budget*.py" -v
python -B -m unittest discover -s tests -p "test_build_candidate.py" -v
```

Windows results cannot establish Linux `dir_fd`, ownership, symlink or systemd behavior. Real Linux filesystem checks must be reported separately. Passing these tests does not establish Gateway startup, current device registration, API success, physical lock release, or commercial entitlement.

Never overwrite helpers, hashes, manifests, registries or expiry units belonging to an active or retained cycle with these generated candidates. A future installation needs a separately reviewed fresh isolation cycle with coherent helper pins, ownership and cleanup. This builder does not perform that migration or extend access.

The authorized physical test is limited to one ordinary open of the verified target and its unique door channel, with onsite confirmation of release and subsequent relock. All-door ID 65535, keep-open, automatic retries, personnel and face provisioning remain excluded. Record send intent durably before dispatch; timeout or an uncertain response consumes the one attempt. Gateway acknowledgement and onsite lock behavior are separate results. Production status remains NO_GO.
