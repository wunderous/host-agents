// Release notes for a pinned Rust release: GITHUB_REF_NAME=v<version> node scripts/release_notes.js
const pin = require('../release/' + process.env.GITHUB_REF_NAME + '.json')
const s = pin.source
console.log(`Host Agent ${pin.version}, built in Rust from [${s.repository}@${s.commit.slice(0, 12)}](https://github.com/${s.repository}/releases/tag/${s.tag}) (candidate \`${s.candidate}\`, [evidence](${s.evidence})).`)
console.log('')
console.log('These are the files of that release, unchanged; every digest is pinned in `release/' + process.env.GITHUB_REF_NAME + '.json`. There is no Windows binary. The Go agent is retired; its v0.2.x releases stay published, and v0.2.4 is the release existing Go hosts upgrade from.')
