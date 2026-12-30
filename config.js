/**
 * PSI 看板生产配置（已连接真实 Supabase 项目）。
 *
 * 安全说明：
 *   - 本文件是浏览器端公开配置，只能放 publishable / anon key。
 *   - 严禁把 service_role key、数据库密码、用户登录密码写进本文件或任何前端文件。
 *   - 数据隔离由 Supabase RLS 策略在服务端强制，前端无法绕过。
 */
window.PSI_CONFIG = {
  mode: 'supabase',

  supabaseUrl: 'https://bltritaxsgaexvbtsiuq.supabase.co',
  supabaseAnonKey: 'sb_publishable_OFM4UsfQI-y53jQC7MaV0Q_okPPtvc3'
};
