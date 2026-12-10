import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';

const MAX_BYTES = 512 * 1024;
const SOURCE = String.raw`
using System;
using System.IO;
using System.Text;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

public static class NativeArchiveMaintenanceWriter {
  const uint FILE_READ_ATTRIBUTES=0x80, FILE_LIST_DIRECTORY=1, FILE_READ_DATA=1, FILE_WRITE_DATA=2, READ_CONTROL=0x20000, DELETE=0x10000, SYNCHRONIZE=0x100000;
  const uint SHARE_READ=1, SHARE_WRITE=2, OPEN_EXISTING=3, FILE_CREATE=2, OPEN_REPARSE=0x00200000, BACKUP_SEMANTICS=0x02000000;
  const uint FILE_OPEN=1, OPEN_REPARSE_NT=0x00200000, SYNC_NONALERT=0x20, DIRECTORY_FILE=1, NON_DIRECTORY_FILE=0x40;
  const uint ATTR_READONLY=1, ATTR_SYSTEM=4, ATTR_DIRECTORY=0x10, ATTR_REPARSE=0x400, ATTR_ENCRYPTED=0x4000;
  const int STATUS_OBJECT_NAME_NOT_FOUND=unchecked((int)0xC0000034), STATUS_OBJECT_PATH_NOT_FOUND=unchecked((int)0xC000003A);
  const int FileAttributeTagInfoClass=9, NtFileRenameInformation=10;
  const int OBJ_CASE_INSENSITIVE=0x40;
  [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low, High; }
  [StructLayout(LayoutKind.Sequential)] struct BY_HANDLE_FILE_INFORMATION { public uint FileAttributes; public FILETIME CreationTime, LastAccessTime, LastWriteTime; public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_ATTRIBUTE_TAG_INFO { public uint FileAttributes, ReparseTag; }
  [StructLayout(LayoutKind.Sequential)] struct ACL_SIZE_INFORMATION { public uint AceCount, AclBytesInUse, AclBytesFree; }
  [StructLayout(LayoutKind.Sequential)] struct UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct OBJECT_ATTRIBUTES { public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService; }
  [StructLayout(LayoutKind.Sequential)] struct IO_STATUS_BLOCK { public IntPtr Status; public UIntPtr Information; }
  [StructLayout(LayoutKind.Sequential)] struct RENAME_HEADER { public uint Flags; public IntPtr RootDirectory; public uint FileNameLength; }
  sealed class Meta { public ulong Dev, Ino; public uint Links, Attr; public bool Directory, Reparse; }
  sealed class Request { public string Action, Root, Relative, TargetRelative, RootDev, RootIno, FileDev, FileIno, Tx, Binding, Baseline, Proposal, Content; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string p,uint a,uint s,IntPtr sec,uint c,uint f,IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr h,out BY_HANDLE_FILE_INFORMATION i);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr h,int cls,out FILE_ATTRIBUTE_TAG_INFO i,uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileSizeEx(IntPtr h,out long size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetFilePointerEx(IntPtr h,long d,IntPtr p,uint m);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadFile(IntPtr h,byte[] b,uint n,out uint got,IntPtr o);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr h,byte[] b,uint n,out uint put,IntPtr o);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool FlushFileBuffers(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern int GetSecurityInfo(IntPtr h,int objectType,uint securityInfo,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetAclInformation(IntPtr acl,out ACL_SIZE_INFORMATION info,uint size,int infoClass);
  [DllImport("advapi32.dll", SetLastError=true)] static extern uint GetLengthSid(IntPtr sid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr LocalFree(IntPtr h);
  [DllImport("ntdll.dll", ExactSpelling=true)] static extern int NtCreateFile(out IntPtr h,uint access,ref OBJECT_ATTRIBUTES oa,out IO_STATUS_BLOCK io,IntPtr allocation,uint attrs,uint share,uint disposition,uint options,IntPtr ea,uint eaLength);
  [DllImport("ntdll.dll", ExactSpelling=true)] static extern int NtSetInformationFile(IntPtr h,out IO_STATUS_BLOCK io,IntPtr info,uint size,int cls);
  static bool Good(IntPtr h) { return h!=IntPtr.Zero && h!=new IntPtr(-1); }
  static void Close(ref IntPtr h) { if(Good(h)) CloseHandle(h); h=IntPtr.Zero; }
  static bool ValidLeaf(string s) { return !String.IsNullOrEmpty(s)&&s!="."&&s!=".."&&s.IndexOfAny(new char[]{'\\','/',':','\0'})<0; }
  static IntPtr OpenRoot(string p,out IntPtr[] chain) { chain=new IntPtr[0];string volume=Path.GetPathRoot(p);if(String.IsNullOrEmpty(volume)||volume.Length!=3||volume[1]!=':'||volume[2]!='\\')throw new Exception("root-path-form-denied");IntPtr h=CreateFileW(volume,FILE_READ_ATTRIBUTES|FILE_LIST_DIRECTORY,SHARE_READ|SHARE_WRITE,IntPtr.Zero,OPEN_EXISTING,BACKUP_SEMANTICS|OPEN_REPARSE,IntPtr.Zero);if(!Good(h))throw new Exception("root-open-failed");var held=new System.Collections.Generic.List<IntPtr>();held.Add(h);Meta vm=ReadMeta(h);if(!vm.Directory||vm.Reparse)throw new Exception("root-volume-invalid");string rest=p.Substring(volume.Length).Trim('\\');string[] names=rest.Length==0?new string[0]:rest.Split('\\');foreach(string name in names){if(!ValidLeaf(name))throw new Exception("root-component-invalid");IntPtr next;int s=OpenRelative(h,name,true,false,false,false,out next);if(s<0||!Good(next))throw new Exception("root-component-open-failed");Meta m=ReadMeta(next);if(!m.Directory||m.Reparse)throw new Exception("root-component-reparse-blocked");held.Add(next);h=next;}chain=held.ToArray();return h; }
  static int OpenRelative(IntPtr parent,string leaf,bool dir,bool createNew,bool rename,bool denyWrite,out IntPtr h) {
    h=IntPtr.Zero;if(!ValidLeaf(leaf))return unchecked((int)0xC000000D);IntPtr nb=Marshal.StringToHGlobalUni(leaf),ub=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
    try { UNICODE_STRING us=new UNICODE_STRING{Length=(ushort)(leaf.Length*2),MaximumLength=(ushort)((leaf.Length+1)*2),Buffer=nb};Marshal.StructureToPtr(us,ub,false);OBJECT_ATTRIBUTES oa=new OBJECT_ATTRIBUTES{Length=Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)),RootDirectory=parent,ObjectName=ub,Attributes=OBJ_CASE_INSENSITIVE};IO_STATUS_BLOCK io;uint access=FILE_READ_ATTRIBUTES|SYNCHRONIZE|(dir?FILE_LIST_DIRECTORY:FILE_READ_DATA)|(denyWrite?READ_CONTROL:0)|(rename?DELETE:0)|(createNew?FILE_WRITE_DATA:0);uint opts=OPEN_REPARSE_NT|SYNC_NONALERT|(dir?DIRECTORY_FILE:NON_DIRECTORY_FILE);return NtCreateFile(out h,access,ref oa,out io,IntPtr.Zero,0x80,SHARE_READ|(denyWrite?0:SHARE_WRITE),createNew?FILE_CREATE:FILE_OPEN,opts,IntPtr.Zero,0); }
    finally { Marshal.FreeHGlobal(ub);Marshal.FreeHGlobal(nb); }
  }
  static Meta ReadMeta(IntPtr h) { BY_HANDLE_FILE_INFORMATION b;if(!GetFileInformationByHandle(h,out b))throw new Exception("identity-read-failed");FILE_ATTRIBUTE_TAG_INFO t;if(!GetFileInformationByHandleEx(h,FileAttributeTagInfoClass,out t,(uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO))))throw new Exception("attribute-read-failed");return new Meta{Dev=b.VolumeSerialNumber,Ino=((ulong)b.FileIndexHigh<<32)|b.FileIndexLow,Links=b.NumberOfLinks,Attr=t.FileAttributes,Directory=(t.FileAttributes&ATTR_DIRECTORY)!=0,Reparse=(t.FileAttributes&ATTR_REPARSE)!=0}; }
  static void Match(Meta m,string dev,string ino,bool directory) { if(m.Directory!=directory||m.Reparse||m.Dev!=(uint)UInt64.Parse(dev)||m.Ino!=UInt64.Parse(ino)||(directory?m.Links<1:m.Links!=1))throw new Exception("identity-or-type-conflict"); }
  static byte[][] Security(IntPtr h) { IntPtr owner,group,dacl,sacl,sd;int status=GetSecurityInfo(h,1,5,out owner,out group,out dacl,out sacl,out sd);if(status!=0)throw new Exception("security-metadata-unavailable");try{if(owner==IntPtr.Zero)throw new Exception("security-metadata-invalid");uint sidLength=GetLengthSid(owner);if(sidLength==0||sidLength>65536)throw new Exception("security-metadata-invalid");byte[] sid=new byte[sidLength];Marshal.Copy(owner,sid,0,sid.Length);byte[] acl;if(dacl==IntPtr.Zero)acl=new byte[0];else{ACL_SIZE_INFORMATION info;if(!GetAclInformation(dacl,out info,(uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)),2)||info.AclBytesInUse>65536)throw new Exception("security-metadata-invalid");acl=new byte[info.AclBytesInUse];Marshal.Copy(dacl,acl,0,acl.Length);}return new byte[][]{sid,acl};}finally{if(sd!=IntPtr.Zero)LocalFree(sd);} }
  static void RequireSameSecurity(IntPtr source,IntPtr candidate) { byte[][] a=Security(source),b=Security(candidate);if(a[0].Length!=b[0].Length||!a[0].SequenceEqual(b[0])||a[1].Length!=b[1].Length||!a[1].SequenceEqual(b[1]))throw new Exception("security-metadata-conflict"); }
  static void WriteAll(IntPtr h,byte[] b) { uint n;if(!WriteFile(h,b,(uint)b.Length,out n,IntPtr.Zero)||n!=(uint)b.Length||!FlushFileBuffers(h))throw new Exception("stage-write-failed"); }
  static byte[] ReadAll(IntPtr h) { long size;if(!GetFileSizeEx(h,out size)||size<0||size>524288)throw new Exception("document-size-invalid");if(!SetFilePointerEx(h,0,IntPtr.Zero,0))throw new Exception("document-seek-failed");byte[] b=new byte[(int)size];uint n;if(!ReadFile(h,b,(uint)b.Length,out n,IntPtr.Zero)||n!=(uint)b.Length)throw new Exception("document-read-failed");return b; }
  static string Hash(byte[] b) { using(SHA256 s=SHA256.Create())return BitConverter.ToString(s.ComputeHash(b)).Replace("-","").ToLowerInvariant(); }
  static void VerifyHash(IntPtr h,string expected) { if(Hash(ReadAll(h))!=expected)throw new Exception("digest-conflict"); }
  static int RenameNoReplace(IntPtr source,IntPtr dir,string leaf) { byte[] name=Encoding.Unicode.GetBytes(leaf);int rootOffset=(int)Marshal.OffsetOf(typeof(RENAME_HEADER),"RootDirectory");int lenOffset=(int)Marshal.OffsetOf(typeof(RENAME_HEADER),"FileNameLength");int nameOffset=lenOffset+sizeof(uint);int size=Marshal.SizeOf(typeof(RENAME_HEADER))+name.Length;IntPtr p=Marshal.AllocHGlobal(size);try{for(int i=0;i<size;i++)Marshal.WriteByte(p,i,0);Marshal.WriteInt32(p,0,0);Marshal.WriteIntPtr(p,rootOffset,dir);Marshal.WriteInt32(p,lenOffset,name.Length);Marshal.Copy(name,0,IntPtr.Add(p,nameOffset),name.Length);IO_STATUS_BLOCK io;int status=NtSetInformationFile(source,out io,p,(uint)size,NtFileRenameInformation);return status<0?status:unchecked((int)io.Status.ToInt64());}finally{Marshal.FreeHGlobal(p);} }
  static string[] Components(string relative) { string[] p=relative.Split('/');if(p.Length<2||p.Any(x=>!ValidLeaf(x))||!relative.EndsWith(".md",StringComparison.OrdinalIgnoreCase))throw new Exception("markdown-path-invalid");return p; }
  static IntPtr OpenParent(IntPtr root,string[] parts,out IntPtr[] dirs) { dirs=new IntPtr[parts.Length-1];IntPtr parent=root;for(int i=0;i<parts.Length-1;i++){int s=OpenRelative(parent,parts[i],true,false,false,false,out dirs[i]);if(s<0||!Good(dirs[i]))throw new Exception("path-component-open-failed");Meta d=ReadMeta(dirs[i]);if(!d.Directory||d.Reparse)throw new Exception("path-component-reparse-blocked");parent=dirs[i];}return parent; }
  static void CloseDirs(ref IntPtr[] dirs) { if(dirs!=null)for(int i=dirs.Length-1;i>=0;i--)Close(ref dirs[i]); }
  static string[] ReadRequest(string raw) { string decoded=Encoding.UTF8.GetString(Convert.FromBase64String(raw.Trim()));return decoded.Split(new char[]{'\n'},StringSplitOptions.None); }
  static string JournalText(Request r,string originalDev,string originalIno,string stageDev,string stageIno) { string[] f={"1",r.Tx,r.Binding,r.RootDev,r.RootIno,r.Relative,r.Baseline,r.Proposal,originalDev,originalIno,stageDev,stageIno};return String.Join("\n",f.Select(x=>Convert.ToBase64String(Encoding.UTF8.GetBytes(x))).ToArray()); }
  static string[] DecodeJournal(IntPtr h) { string text=Encoding.UTF8.GetString(ReadAll(h));string[] rows=text.Split('\n');return rows.Select(x=>Encoding.UTF8.GetString(Convert.FromBase64String(x))).ToArray(); }
  static void VerifyJournal(string[] j,Request r) { if(j.Length!=12||j[0]!="1"||j[1]!=r.Tx||j[2]!=r.Binding||j[3]!=r.RootDev||j[4]!=r.RootIno||j[5]!=r.Relative||j[6]!=r.Baseline||j[7]!=r.Proposal)throw new Exception("journal-binding-conflict"); }
  static string Leaf(string baseLeaf,string tx,string suffix) { return "."+baseLeaf+".codex-"+tx+"."+suffix; }
  static int Write(Request r) {
    IntPtr root=IntPtr.Zero,target=IntPtr.Zero,stage=IntPtr.Zero,jnext=IntPtr.Zero,journal=IntPtr.Zero,parent=IntPtr.Zero;IntPtr[] dirs=null,rootChain=null;
    string[] parts=Components(r.Relative);string leaf=parts[parts.Length-1];string stageName=Leaf(leaf,r.Tx,"stage"),backupName=Leaf(leaf,r.Tx,"original"),journalName=Leaf(leaf,r.Tx,"journal"),journalNext=journalName+".next";
    try {
      root=OpenRoot(r.Root,out rootChain);Meta rm=ReadMeta(root);Match(rm,r.RootDev,r.RootIno,true);parent=OpenParent(root,parts,out dirs);
      int s=OpenRelative(parent,leaf,false,false,true,true,out target);if(s<0||!Good(target))throw new Exception("target-open-failed");Meta tm=ReadMeta(target);Match(tm,r.FileDev,r.FileIno,false);if((tm.Attr&(ATTR_ENCRYPTED|ATTR_READONLY|ATTR_SYSTEM))!=0)throw new Exception("sensitive-source-attributes-unsupported");VerifyHash(target,r.Baseline);
      int st=OpenRelative(parent,stageName,false,true,true,true,out stage);if(st<0||!Good(stage))throw new Exception("stage-name-conflict");RequireSameSecurity(target,stage);byte[] proposal=Convert.FromBase64String(r.Content);if(proposal.Length>524288)throw new Exception("proposal-too-large");WriteAll(stage,proposal);VerifyHash(stage,r.Proposal);Meta sm=ReadMeta(stage);if(sm.Links!=1||sm.Reparse||sm.Directory)throw new Exception("stage-identity-invalid");
      string journalData=JournalText(r,tm.Dev.ToString(),tm.Ino.ToString(),sm.Dev.ToString(),sm.Ino.ToString());byte[] jb=Encoding.UTF8.GetBytes(journalData);int js=OpenRelative(parent,journalNext,false,true,true,true,out jnext);if(js<0||!Good(jnext))throw new Exception("journal-temp-conflict");WriteAll(jnext,jb);if(RenameNoReplace(jnext,parent,journalName)<0)throw new Exception("journal-publish-failed");Close(ref jnext);int jo=OpenRelative(parent,journalName,false,false,false,true,out journal);if(jo<0||!Good(journal))throw new Exception("journal-open-failed");if(Hash(ReadAll(journal))!=Hash(jb))throw new Exception("journal-readback-failed");
      VerifyHash(target,r.Baseline);VerifyHash(stage,r.Proposal);if(RenameNoReplace(target,parent,backupName)<0)throw new Exception("target-preserve-failed");if(RenameNoReplace(stage,parent,leaf)<0){int rb=RenameNoReplace(target,parent,leaf);if(rb<0)throw new Exception("write-and-rollback-conflict");throw new Exception("proposal-publish-failed");}
      VerifyHash(stage,r.Proposal);VerifyHash(target,r.Baseline); // target handle now names the preserved original; stage handle names the proposal.
      Meta bm=ReadMeta(target),pm=ReadMeta(stage);if(bm.Dev!=tm.Dev||bm.Ino!=tm.Ino||pm.Dev!=sm.Dev||pm.Ino!=sm.Ino)throw new Exception("post-write-identity-conflict");
      Console.WriteLine("OK|write|"+r.Tx+"|"+r.Baseline+"|"+r.Proposal);return 0;
    } catch(Exception e) { Console.WriteLine("FAIL|"+e.Message);return 20; }
    finally { Close(ref journal);Close(ref jnext);Close(ref stage);Close(ref target);CloseDirs(ref dirs);CloseDirs(ref rootChain); }
  }
  static bool TryOpen(IntPtr parent,string leaf,bool rename,string label,out IntPtr h) { int s=OpenRelative(parent,leaf,false,false,rename,true,out h);if(s==STATUS_OBJECT_NAME_NOT_FOUND||s==STATUS_OBJECT_PATH_NOT_FOUND){h=IntPtr.Zero;return false;}if(s<0||!Good(h))throw new Exception("recovery-"+label+"-open-"+s.ToString("X8"));return true; }
  static int Recover(Request r) {
    IntPtr root=IntPtr.Zero,journal=IntPtr.Zero,target=IntPtr.Zero,backup=IntPtr.Zero,stage=IntPtr.Zero,parent=IntPtr.Zero;IntPtr[] dirs=null,rootChain=null;
    string[] parts=Components(r.Relative);string leaf=parts[parts.Length-1];string stageName=Leaf(leaf,r.Tx,"stage"),backupName=Leaf(leaf,r.Tx,"original"),journalName=Leaf(leaf,r.Tx,"journal");
    try {
      root=OpenRoot(r.Root,out rootChain);Match(ReadMeta(root),r.RootDev,r.RootIno,true);parent=OpenParent(root,parts,out dirs);
      if(!TryOpen(parent,journalName,false,"journal",out journal))throw new Exception("recovery-journal-missing");string[] j=DecodeJournal(journal);VerifyJournal(j,r);
      string od=j[8],oi=j[9],sd=j[10],si=j[11];bool hasTarget=TryOpen(parent,leaf,true,"target",out target),hasBackup=TryOpen(parent,backupName,true,"backup",out backup),hasStage=TryOpen(parent,stageName,true,"stage",out stage);
      bool targetOriginal=false,targetProposal=false,backupOriginal=false;
      if(hasTarget){Meta m=ReadMeta(target);if(m.Dev==UInt64.Parse(od)&&m.Ino==UInt64.Parse(oi)){VerifyHash(target,r.Baseline);targetOriginal=true;}else if(m.Dev==UInt64.Parse(sd)&&m.Ino==UInt64.Parse(si)){VerifyHash(target,r.Proposal);targetProposal=true;}else throw new Exception("recovery-target-identity-conflict");}
      if(hasBackup){Meta m=ReadMeta(backup);if(m.Dev!=UInt64.Parse(od)||m.Ino!=UInt64.Parse(oi))throw new Exception("recovery-backup-identity-conflict");VerifyHash(backup,r.Baseline);backupOriginal=true;}
      if(hasStage){Meta m=ReadMeta(stage);if(m.Dev!=UInt64.Parse(sd)||m.Ino!=UInt64.Parse(si))throw new Exception("recovery-stage-identity-conflict");VerifyHash(stage,r.Proposal);}
      if(targetProposal&&backupOriginal){if(RenameNoReplace(target,parent,stageName)<0)throw new Exception("recovery-preserve-proposal-failed");if(RenameNoReplace(backup,parent,leaf)<0)throw new Exception("recovery-restore-baseline-failed");}
      else if(!hasTarget&&backupOriginal){if(RenameNoReplace(backup,parent,leaf)<0)throw new Exception("recovery-restore-baseline-failed");}
      else if(targetOriginal&&!hasBackup){ /* Already at baseline; never replay the proposal. */ }
      else throw new Exception("recovery-state-ambiguous");
      Close(ref stage);Close(ref backup);Close(ref target);
      if(TryOpen(parent,leaf,false,"readback",out target)){VerifyHash(target,r.Baseline);Meta t=ReadMeta(target);if(t.Dev!=UInt64.Parse(od)||t.Ino!=UInt64.Parse(oi))throw new Exception("recovery-readback-identity-conflict");}
      else throw new Exception("recovery-target-missing-after-rollback");
      Console.WriteLine("OK|recover|"+r.Tx+"|"+r.Baseline);return 0;
    } catch(Exception e) { Console.WriteLine("FAIL|"+e.Message);return 30; }
    finally { Close(ref stage);Close(ref backup);Close(ref target);Close(ref journal);CloseDirs(ref dirs);CloseDirs(ref rootChain); }
  }
  static int Move(Request r) {
    IntPtr root=IntPtr.Zero,sourceParent=IntPtr.Zero,targetParent=IntPtr.Zero,source=IntPtr.Zero;IntPtr[] rootChain=null,sourceDirs=null,targetDirs=null;
    string[] sourceParts=Components(r.Relative),targetParts=Components(r.TargetRelative);string sourceLeaf=sourceParts[sourceParts.Length-1],targetLeaf=targetParts[targetParts.Length-1];
    try {
      root=OpenRoot(r.Root,out rootChain);Match(ReadMeta(root),r.RootDev,r.RootIno,true);
      sourceParent=OpenParent(root,sourceParts,out sourceDirs);targetParent=OpenParent(root,targetParts,out targetDirs);
      int s=OpenRelative(sourceParent,sourceLeaf,false,false,true,true,out source);if(s<0||!Good(source))throw new Exception("move-source-open-failed");
      Meta original=ReadMeta(source);Match(original,r.FileDev,r.FileIno,false);if(original.Links!=1||(original.Attr&(ATTR_ENCRYPTED|ATTR_READONLY|ATTR_SYSTEM))!=0)throw new Exception("move-source-type-denied");VerifyHash(source,r.Baseline);
      if(RenameNoReplace(source,targetParent,targetLeaf)<0)throw new Exception("move-target-conflict");
      VerifyHash(source,r.Baseline);Meta moved=ReadMeta(source);if(moved.Dev!=original.Dev||moved.Ino!=original.Ino||moved.Links!=1||moved.Directory||moved.Reparse)throw new Exception("move-source-identity-changed");
      IntPtr sourceAgain=IntPtr.Zero;try { int missing=OpenRelative(sourceParent,sourceLeaf,false,false,false,true,out sourceAgain);if(missing>=0&&Good(sourceAgain))throw new Exception("move-source-still-present");if(missing!=STATUS_OBJECT_NAME_NOT_FOUND&&missing!=STATUS_OBJECT_PATH_NOT_FOUND)throw new Exception("move-source-readback-failed"); }
      finally { Close(ref sourceAgain); }
      Console.WriteLine("OK|move|"+r.Baseline);return 0;
    } catch(Exception e) { Console.WriteLine("FAIL|"+e.Message);return 50; }
    finally { Close(ref source);CloseDirs(ref targetDirs);CloseDirs(ref sourceDirs);CloseDirs(ref rootChain); }
  }
  public static int Run(string raw) {
    try { string[] x=ReadRequest(raw);if(x.Length!=12)throw new Exception("request-shape-invalid-"+x.Length);Request r=new Request{Action=x[0],Root=x[1],Relative=x[2],RootDev=x[3],RootIno=x[4],FileDev=x[5],FileIno=x[6],Tx=x[7],Binding=x[8],Baseline=x[9],Proposal=x[10],Content=x[11],TargetRelative=x[11]};if(r.Action=="write")return Write(r);if(r.Action=="recover")return Recover(r);if(r.Action=="move")return Move(r);throw new Exception("operation-invalid"); }
    catch(Exception e){Console.WriteLine("FAIL|"+e.Message);return 40;}
  }
}
`;

function validDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function validTx(value) { return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value); }

function powershellPath(env) {
  if (process.platform !== 'win32') throw new Error('archive-native-writer-unsupported-platform');
  const root = env.SystemRoot ?? env.WINDIR;
  if (!root) throw new Error('archive-native-writer-runtime-unavailable');
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function invokeNative({ input, env }) {
  const powershell = powershellPath(env);
  const source64 = Buffer.from(SOURCE, 'utf8').toString('base64');
  const command = "$ErrorActionPreference='Stop'; $src=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())); $req=[Console]::In.ReadToEnd(); Add-Type -TypeDefinition $src; [Environment]::Exit([NativeArchiveMaintenanceWriter]::Run($req))";
  const encodedCommand = Buffer.from(command, 'utf16le').toString('base64');
  const request64 = Buffer.from(input.map(String).join('\n'), 'utf8').toString('base64');
  const lines = `${source64}\n${request64}\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
      windowsHide: true,
      env: Object.fromEntries(Object.entries({ SystemRoot: env.SystemRoot, WINDIR: env.WINDIR, PATH: env.PATH, TEMP: env.TEMP, TMP: env.TMP }).filter(([, value]) => typeof value === 'string')),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const timeout = setTimeout(() => child.kill(), 15_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; if (output.length > 8192) child.kill(); });
    child.stdin.on('error', () => {});
    child.once('error', () => reject(new Error('archive-native-writer-launch-failed')));
    child.once('close', (code) => {
      clearTimeout(timeout);
      const result = output.trim().split(/\r?\n/).at(-1) ?? '';
      if (code !== 0 || !result.startsWith('OK|')) {
        const safeCode = result.match(/^FAIL\|([A-Za-z0-9-]{1,100})/)?.[1];
        return reject(new Error(safeCode ? `archive-native-writer-${safeCode}` : 'archive-native-writer-operation-failed'));
      }
      resolve(result);
    });
    child.stdin.end(lines);
  });
}

async function checkedLocation(store, archiveWorkspace, expectedBindingId) {
  const location = await archiveWorkspace.getArchiveLocation();
  if (!location?.identityValid || !location.root || location.bindingId !== expectedBindingId) throw new Error('archive-native-writer-binding-changed');
  const pinned = store.db.prepare('SELECT root_dev,root_ino,binding_id FROM archive_workspace_location WHERE id=1').get();
  if (!pinned || pinned.binding_id !== expectedBindingId || !pinned.root_dev || !pinned.root_ino) throw new Error('archive-native-writer-binding-unavailable');
  const stat = await fs.lstat(location.root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== pinned.root_dev || String(stat.ino) !== pinned.root_ino) throw new Error('archive-native-writer-root-invalid');
  return { ...location, rootDev: pinned.root_dev, rootIno: pinned.root_ino };
}

function validateInput(input) {
  if (!input || !validTx(input.proposalId) || typeof input.bindingId !== 'string' || !input.bindingId
    || typeof input.relativePath !== 'string' || typeof input.content !== 'string'
    || !validDigest(input.expectedDigest) || !validDigest(input.proposalDigest)
    || createHashOf(input.content) !== input.proposalDigest || Buffer.byteLength(input.content, 'utf8') > MAX_BYTES) {
    throw new Error('archive-native-writer-input-invalid');
  }
  let relativePath;
  try { relativePath = normalizeRelPath(input.relativePath); } catch { throw new Error('archive-native-writer-path-invalid'); }
  if (relativePath !== input.relativePath || !/\.md$/i.test(relativePath) || LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0])) throw new Error('archive-native-writer-path-denied');
  return relativePath;
}

function createHashOf(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

async function run({ action, store, archiveWorkspace, request, env }) {
  const location = await checkedLocation(store, archiveWorkspace, request.bindingId);
  const relativePath = request.relativePath;
  const parts = relativePath.split('/');
  let fileDev = '', fileIno = '';
  if (action === 'write') {
    const target = path.join(location.root, ...parts);
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('archive-native-writer-target-invalid');
    fileDev = String(stat.dev); fileIno = String(stat.ino);
  }
  if (action === 'move') {
    const source = path.join(location.root, ...parts);
    const stat = await fs.lstat(source, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('archive-native-writer-target-invalid');
    fileDev = String(request.expectedIdentity?.dev ?? stat.dev); fileIno = String(request.expectedIdentity?.ino ?? stat.ino);
  }
  if (action === 'write' && !validDigest(request.proposalDigest)) throw new Error('archive-native-writer-input-invalid');
  const input = [action, location.root, relativePath, location.rootDev, location.rootIno,
    fileDev, fileIno, request.proposalId, request.bindingId,
    request.expectedDigest, request.proposalDigest,
    action === 'write' ? Buffer.from(request.content, 'utf8').toString('base64') : action === 'move' ? request.targetPath : ''];
  await invokeNative({ input, env });
  const current = await checkedLocation(store, archiveWorkspace, request.bindingId);
  if (current.rootDev !== location.rootDev || current.rootIno !== location.rootIno) throw new Error('archive-native-writer-binding-changed');
  if (action === 'write') return {
    bindingId: request.bindingId, relativePath,
    baselineDigest: request.expectedDigest, proposalDigest: request.proposalDigest,
  };
  if (action === 'move') return { bindingId: request.bindingId, sourcePath: relativePath,
    targetPath: request.targetPath, digest: request.expectedDigest };
  return { recovered: true, relativePath, bindingId: request.bindingId, baselineDigest: request.expectedDigest };
}

export function createNativeArchiveMaintenanceWriter({ store, archiveWorkspace, env = process.env } = {}) {
  if (!store?.db || typeof store.db.prepare !== 'function' || typeof archiveWorkspace?.getArchiveLocation !== 'function') throw new Error('archive-native-writer-dependencies-invalid');
  const writer = async (input) => {
    const relativePath = validateInput(input);
    return run({ action: 'write', store, archiveWorkspace, request: { ...input, relativePath }, env });
  };
  writer.recover = async (input) => {
    if (!input || !validTx(input.proposalId) || typeof input.bindingId !== 'string'
      || !validDigest(input.baselineDigest) || !validDigest(input.proposalDigest)
      || typeof input.relativePath !== 'string') throw new Error('archive-native-writer-recovery-input-invalid');
    const relativePath = exactPath(input.relativePath);
    return run({ action: 'recover', store, archiveWorkspace, request: { ...input, relativePath, expectedDigest: input.baselineDigest }, env });
  };
  writer.move = async (input) => {
    if (!input || typeof input.bindingId !== 'string' || !input.bindingId || typeof input.sourcePath !== 'string'
      || typeof input.targetPath !== 'string' || !validDigest(input.expectedDigest)
      || (input.expectedIdentity !== undefined && (!input.expectedIdentity || typeof input.expectedIdentity.dev !== 'string'
        || typeof input.expectedIdentity.ino !== 'string' || !/^\d+$/u.test(input.expectedIdentity.dev)
        || !/^\d+$/u.test(input.expectedIdentity.ino)))) throw new Error('archive-native-writer-move-input-invalid');
    const sourcePath = movePath(input.sourcePath), targetPath = movePath(input.targetPath);
    if (sourcePath.toLocaleLowerCase('en-US') === targetPath.toLocaleLowerCase('en-US')) throw new Error('archive-native-writer-move-path-equal');
    return run({ action: 'move', store, archiveWorkspace, request: {
      proposalId: randomUUID(), bindingId: input.bindingId, relativePath: sourcePath, targetPath,
      expectedDigest: input.expectedDigest, proposalDigest: input.expectedDigest, expectedIdentity: input.expectedIdentity,
    }, env });
  };
  return writer;
}

function exactPath(value) {
  let relativePath;
  try { relativePath = normalizeRelPath(value); } catch { throw new Error('archive-native-writer-path-invalid'); }
  if (relativePath !== value || !/\.md$/i.test(relativePath) || LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0])) throw new Error('archive-native-writer-path-denied');
  return relativePath;
}

function movePath(value) {
  const relativePath = exactPath(value);
  if (relativePath.split('/').some((part) => part.startsWith('.') || part.endsWith(' ') || part.endsWith('.') || /[<>:"|?*\x00-\x1f]/.test(part)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) throw new Error('archive-native-writer-path-denied');
  return relativePath;
}
