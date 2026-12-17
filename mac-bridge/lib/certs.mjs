import { execFileSync } from "node:child_process";
import { X509Certificate, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CA_NAME = "SiriLLM Bridge Local CA";
/** 本地 CA 的名称约束：就算 CA 私钥泄露，也只能签这两个域名下的证书，签不了银行、邮箱等任何其他网站 */
const PERMITTED = ["qianwen.com", "yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com"];
/** 叶子证书有效期：macOS 对自签根签发的服务器证书要求不超过 825 天，这里取 397 天，到期前 30 天自动换 */
const LEAF_DAYS = 397;
const RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;

/** 找 openssl：优先 OPENSSL 环境变量，其次系统自带的 /usr/bin/openssl（launchd 里 PATH 很短） */
function opensslBin() {
	if (process.env.OPENSSL) return process.env.OPENSSL;
	for (const candidate of ["/usr/bin/openssl", "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl"]) if (existsSync(candidate)) return candidate;
	return "openssl";
}

const run = args => execFileSync(opensslBin(), args, { stdio: ["ignore", "pipe", "pipe"] });

/**
 * 保证本地 CA 和叶子证书存在且有效；返回 { key, cert, ca, caPath, created }。
 * @param {{home:string, hosts:string[], now?:number}} options
 */
export function ensureCerts({ home, hosts, now = Date.now() }) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	chmodSync(home, 0o700);
	const caKey = join(home, "ca.key");
	const caPem = join(home, "ca.pem");
	const leafKey = join(home, "leaf.key");
	const leafPem = join(home, "leaf.pem");
	let created = false;

	if (!existsSync(caKey) || !existsSync(caPem)) {
		const cnf = join(home, "ca.cnf");
		writeFileSync(
			cnf,
			[
				"[req]",
				"distinguished_name = dn",
				"prompt = no",
				"[dn]",
				`CN = ${CA_NAME}`,
				"O = SiriLLM Bridge",
				"[v3_ca]",
				"basicConstraints = critical,CA:TRUE,pathlen:0",
				"keyUsage = critical,keyCertSign,cRLSign",
				"subjectKeyIdentifier = hash",
				`nameConstraints = critical,${PERMITTED.map(name => `permitted;DNS:${name}`).join(",")},excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0`,
				"",
			].join("\n"),
		);
		run(["req", "-x509", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "3650", "-keyout", caKey, "-out", caPem, "-config", cnf, "-extensions", "v3_ca"]);
		rmSync(cnf, { force: true });
		rmSync(leafPem, { force: true });
		created = true;
	}
	chmodSync(caKey, 0o600);

	if (needsLeaf(leafPem, leafKey, hosts, caPem, now)) {
		const csr = join(home, "leaf.csr");
		const req = join(home, "leaf-req.cnf");
		const ext = join(home, "leaf-ext.cnf");
		writeFileSync(req, ["[req]", "distinguished_name = dn", "prompt = no", "[dn]", `CN = ${hosts[0]}`, ""].join("\n"));
		writeFileSync(
			ext,
			[
				"[v3_leaf]",
				"basicConstraints = critical,CA:FALSE",
				"keyUsage = critical,digitalSignature,keyEncipherment",
				"extendedKeyUsage = serverAuth",
				`subjectAltName = ${hosts.map(host => `DNS:${host}`).join(",")}`,
				"subjectKeyIdentifier = hash",
				"authorityKeyIdentifier = keyid",
				"",
			].join("\n"),
		);
		run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", leafKey, "-out", csr, "-config", req]);
		run(["x509", "-req", "-in", csr, "-CA", caPem, "-CAkey", caKey, "-set_serial", `0x${randomBytes(12).toString("hex")}`, "-days", String(LEAF_DAYS), "-sha256", "-extfile", ext, "-extensions", "v3_leaf", "-out", leafPem]);
		for (const file of [csr, req, ext]) rmSync(file, { force: true });
		created = true;
	}
	chmodSync(leafKey, 0o600);

	return { key: readFileSync(leafKey), cert: readFileSync(leafPem), ca: readFileSync(caPem), caPath: caPem, created };
}

/** 叶子证书不存在、快过期、域名对不上、或不是当前 CA 签的，就要重签 */
function needsLeaf(leafPem, leafKey, hosts, caPem, now) {
	if (!existsSync(leafPem) || !existsSync(leafKey)) return true;
	try {
		const leaf = new X509Certificate(readFileSync(leafPem));
		const ca = new X509Certificate(readFileSync(caPem));
		if (Date.parse(leaf.validTo) - now < RENEW_BEFORE_MS) return true;
		if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) return true;
		const sans = (leaf.subjectAltName ?? "").split(",").map(item => item.trim().replace(/^DNS:/, ""));
		return !hosts.every(host => sans.includes(host));
	} catch {
		return true;
	}
}
