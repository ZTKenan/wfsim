# NOTICE

Sim.DCStat (`dcstat/`) is offered to the WFSim project by its original author
kenan. Distributed under the repository license (AGPL-3.0, see the root
`LICENSE`). Copyright remains with the author; the CLA in the repository root
governs contribution terms.

Third-party and derived material:

- `site/vendor/` contains the WFSim contributor-stats userscript and its
  deployment patches (`apply-patch.js`), generated from the upstream script of
  the same project. No separate third-party license applies.
- `site/download/wfsim-contrib-stats.user.js` is a packaged copy of that
  userscript.
- No npm package, no native dependency, no vendored library beyond the files
  above: `server/server.js` uses Node.js built-ins only.

No user data, credential, deployment path or service configuration of the
production instance is included. `server/data/sample.json` is synthetic.
