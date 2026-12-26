// Edge stub for "dotenv/config". On Workers there is no local .env file and no
// fs/path/os built-ins; platform bindings arrive via setEnv(). This empty
// module keeps the cross-platform `import 'dotenv/config'` from pulling Node
// built-ins into the Worker bundle.
