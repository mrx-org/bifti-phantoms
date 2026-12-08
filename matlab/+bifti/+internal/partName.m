function tmp = partName(dest)
%PARTNAME Unique temporary file name next to DEST, for an atomic write.
%   Write the file to TMP, then movefile(tmp, dest, 'f'): TMP is in the same
%   folder, so the move is a rename and DEST is never seen half-written. The
%   name is unique per call, so concurrent writers of DEST (e.g. parfor workers
%   or several MATLAB sessions sharing the cache) never share a temporary file.
    [~, token] = fileparts(tempname);
    tmp = [dest '.' token '.part'];
end
