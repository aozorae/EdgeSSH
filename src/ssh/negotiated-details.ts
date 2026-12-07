export interface SSHNegotiatedDetails {
  kex: string | null;
  hostKeyAlgorithm: string | null;
  cipherC2S: string;
  cipherS2C: string;
  macC2S: string;
  macS2C: string;
  compression: 'none';
  authMethod: 'publickey' | 'password' | 'keyboard-interactive';
}
