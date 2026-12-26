set dotenv-load := false

default:
    @just --list

# Run the full test suite + typecheck
test:
    bun test
    bun run typecheck

# Build the Node-distributable CLI bundle
build:
    bun run build

# Build the browser playground bundle
build-playground:
    bun run build:playground

# Serve the playground at http://localhost:8733
serve-playground: build-playground
    cd docs && python3 -m http.server 8733

# c8080 is published to npm by .github/workflows/publish.yml when a vX.Y.Z tag
# is pushed on main; see RELEASING.md.

# Run the tests and set the next version: `just bump` · `just bump minor`
bump part="patch": test
    npm version {{ part }} --no-git-tag-version

# Tag the current version and push the tag, which publishes it
tag:
    git tag "v$(node -p 'require("./package.json").version')"
    git push origin "v$(node -p 'require("./package.json").version')"
