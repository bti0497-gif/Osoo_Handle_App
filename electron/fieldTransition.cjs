const fs = require('fs');
const path = require('path');

function allowElectron(roaming, executable) {
  const state = path.join(roaming, 'Osoo_FieldApp_DotNet', 'active-app.txt');
  try {
    if (fs.readFileSync(state, 'utf8').trim() !== 'electron') return false;
  } catch (error) {
    if (error.code !== 'ENOENT') return false;
  }
  // The new installer can require this compatibility patch before taking over.
  try {
    const directory = path.join(roaming, 'Osoo_Handle_App', 'runtime');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'transition-v1.txt'), executable, 'utf8');
  } catch {
    // Failure to register prevents a future handoff, but existing work can continue.
  }
  return true;
}
module.exports = { allowElectron };
