# RC36 Pages deployment authorization

Pull request, main-branch push, schedule and manual qualification workflows retain existing builds, tests and dependency auditing. A source merge is not a production release or a public portal deployment authorization.

The Pages upload and deploy steps now run only on the main branch via an explicit manual workflow dispatch with `deploy_portal: true`. The default is false; ordinary schedules and pushes cannot publish the portal. The deploy job still requires the build to succeed, retains the github-pages environment and minimal Pages/OIDC permissions. Existing portal functionality and build scripts are unchanged.

Use Actions → Public portal and Pages → Run workflow on main and explicitly enable deploy_portal only after the owner has approved portal publication and checked current qualification. This is independent of runtime release authorization.

No deployment is performed by this change.
