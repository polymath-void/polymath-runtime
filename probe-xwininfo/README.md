# probe-xwininfo

One-shot X11 window lister for the install verify step (verifyGui).

Why: `nerdctl exec` into the xpra container is broken on the VM
("OCI runtime exec failed"), so the dashboard cannot ask xpra for its
window list. This image runs `xwininfo -root -tree` from a throwaway
container that shares the Xpra socket volume — `nerdctl run` works
where `nerdctl exec` does not.

Build: `nerdctl --namespace moby build -t polymath/probe-xwininfo:1 -f probe-xwininfo/Dockerfile probe-xwininfo`
(the debs/ dir is the x11-utils Depends closure, downloaded on the host).
Rebuild only when the closure changes. Not an app, not in the catalog.
